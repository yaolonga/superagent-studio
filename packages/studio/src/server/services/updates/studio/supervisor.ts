import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, posix, relative, resolve } from 'node:path'
import { ROOT_DIR_NAME } from '../../../infra/config.js'
import { RUNTIME_HOME } from '../../../infra/runtime.js'
import { type StudioContext, describeStudioInstallation, formatShellArg, selectStudioActive } from './context.js'
import { STUDIO_CLI_NAME } from './identity.js'
import { compareSemver } from '../semver.js'
import { createStudioStore, isStudioProcessAlive, type InternalStudioJob } from './store.js'
import {
  ensureStudioBundle,
  hasBundledRuntime,
  readBundleTransaction,
  recoverBundleTransaction,
  runBundleOperation,
} from './bundle.js'

interface SupervisorOptions {
  readyTimeoutMs?: number
  stopTimeoutMs?: number
  stdio?: 'inherit' | 'ignore'
  signal?: AbortSignal
  bundleOperations?: Partial<{
    ensureStudioBundle: typeof ensureStudioBundle
    hasBundledRuntime: typeof hasBundledRuntime
    readBundleTransaction: typeof readBundleTransaction
    recoverBundleTransaction: typeof recoverBundleTransaction
    runBundleOperation: typeof runBundleOperation
  }>
}

function startupFailure(context: StudioContext, detail: string): string {
  const blocked = /请先停止运行中或已启用自动恢复的 Profile：([^；\r\n]+)/.exec(detail)
  if (!blocked) return `Studio 启动失败：${detail}`
  const projects = blocked[1].split(',').map(name => name.trim())
  const { kind } = describeStudioInstallation(context)
  const cli = kind === 'source' ? ['node', 'packages/studio/dist/server/cli.mjs']
    : kind === 'npm' ? [STUDIO_CLI_NAME] : ['node', join(context.launcherRoot, 'dist', 'server', 'cli.mjs')]
  const target: string[] = []
  if (context.runtimeRoot && context.runtimeRoot !== posix.join(RUNTIME_HOME, ROOT_DIR_NAME))
    target.push('--root', context.runtimeRoot)
  if (context.wslDistro) target.push('--wsl-distro', context.wslDistro)
  const project = (...args: string[]) => [...cli, 'project', ...args, ...target].map(formatShellArg).join(' ')
  // 只为有效项目名生成可复制的命令，避免把错误文本或 --all 当作参数。
  const valid = projects.every(name => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes('..'))
  return [
    'Studio 启动失败：项目尚未确认停止，无法切换内置 SuperAgent 运行包。',
    `受影响的项目：${projects.join('、')}`,
    kind === 'source' ? '处理方法（在仓库根目录执行）：' : '处理方法：',
    '1. 查看项目状态（STATE）和期望状态（DESIRED）：',
    `   ${project('list')}`,
    '2. 确认任务可以中断后，手动停止上述项目：',
    ...(valid ? projects.map(name => `   ${project('stop', name)}`) : ['   请核对列表中的项目 ID，再使用 project stop 停止对应项目。']),
    '3. 停止成功后，重新执行原来的 Studio 启动命令，保留原启动参数。',
    ...(kind === 'source' ? ['   例如：pnpm studio:build:start'] : []),
    '4. Studio 启动后，如需恢复项目，请在「项目」页面手动启动。',
    `诊断信息：${detail}`,
  ].join('\n')
}

/** CLI 是稳定启动入口；仅替换它管理的 HTTP 子进程，不操作 DSH/Profile 进程。 */
export async function runManagerSupervisor(
  context: StudioContext,
  options: SupervisorOptions = {},
): Promise<number> {
  const store = createStudioStore(context.storeDir)
  const bundle = {
    ensureStudioBundle: options.bundleOperations?.ensureStudioBundle ?? ensureStudioBundle,
    hasBundledRuntime: options.bundleOperations?.hasBundledRuntime ?? hasBundledRuntime,
    readBundleTransaction: options.bundleOperations?.readBundleTransaction ?? readBundleTransaction,
    recoverBundleTransaction: options.bundleOperations?.recoverBundleTransaction ?? recoverBundleTransaction,
    runBundleOperation: options.bundleOperations?.runBundleOperation ?? runBundleOperation,
  }
  const children = new Set<ChildProcess>()
  const intentional = new WeakSet<ChildProcess>()
  const readyTimeout = options.readyTimeoutMs ?? 30_000
  const stopTimeout = options.stopTimeoutMs ?? 5_000
  let current: ChildProcess | null = null
  let currentRoot = context.packageRoot
  let switching = false
  let stopping = false
  let finish!: (code: number) => void
  const finished = new Promise<number>((done) => {
    finish = done
  })

  function allowedRoot(root: string): boolean {
    try {
      const actual = realpathSync(root)
      if (actual === realpathSync(context.launcherRoot)) return true
      const rel = relative(realpathSync(join(context.storeDir, 'releases')), actual)
      return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel))
    } catch {
      return false
    }
  }

  const versionAt = (root: string) =>
    String(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version)
  function record(
    job: InternalStudioJob,
    phase: InternalStudioJob['phase'],
    message: string,
    error: string | null = null,
  ) {
    const next = {
      ...job,
      phase,
      error,
      ownerPid: process.pid,
      endedAt: ['done', 'failed', 'rolled-back'].includes(phase) ? new Date().toISOString() : null,
      log: `${job.log}\n${message}`.slice(-120_000),
    }
    store.writeJob(next)
    return next
  }

  async function stopChild(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return
    intentional.add(child)
    await new Promise<void>((done) => {
      const hardTimer = setTimeout(() => {
        child.kill('SIGKILL')
      }, stopTimeout + 2_000)
      const timer = setTimeout(() => {
        child.kill('SIGTERM')
      }, stopTimeout)
      child.once('exit', () => {
        clearTimeout(timer)
        clearTimeout(hardTimer)
        done()
      })
      if (child.connected) child.send({ type: 'manager-stop' }, () => {})
      else child.kill('SIGTERM')
    })
  }

  async function shutdown(code: number) {
    if (stopping) return
    stopping = true
    await Promise.all([...children].map(stopChild))
    finish(code)
  }

  function startChild(root: string, skipStartupCleanup = false): Promise<ChildProcess> {
    if (stopping) return Promise.reject(new Error('Studio 正在停止，取消启动子进程'))
    if (!allowedRoot(root)) return Promise.reject(new Error('Studio版本目录不在受管安装位置'))
    const expectedVersion = versionAt(root)
    const bootId = randomUUID()
    const child = spawn(process.execPath, [join(root, 'dist', 'server', 'index.mjs')], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        SUPERAGENT_MANAGER_LAUNCH_PACKAGE: context.launcherRoot,
        SUPERAGENT_MANAGER_PACKAGE_ROOT: root,
        SUPERAGENT_MANAGER_MANAGER_STORE: context.storeDir,
        SUPERAGENT_MANAGER_SUPERVISED: '1',
        SUPERAGENT_MANAGER_SKIP_STARTUP_CLEANUP: skipStartupCleanup ? '1' : '',
        SUPERAGENT_MANAGER_SKIP_BUNDLE_SETUP: '1',
        SUPERAGENT_MANAGER_BOOT_ID: bootId,
        SUPERAGENT_MANAGER_WSL_DISTRO: context.wslDistro,
        SUPERAGENT_STUDIO_HOME: context.runtimeRoot,
        HOST: context.host,
        PORT: String(context.port),
      },
      windowsHide: true,
      stdio: [options.stdio ?? 'inherit', options.stdio ?? 'inherit', options.stdio ?? 'inherit', 'ipc'],
    })
    children.add(child)
    return new Promise((ready, fail) => {
      let settled = false
      const reject = (error: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        void stopChild(child).then(
          () => fail(error),
          () => fail(error),
        )
      }
      const timer = setTimeout(() => reject(new Error('新版Studio启动超时')), readyTimeout)
      child.once('error', (error) => {
        children.delete(child)
        settled = true
        clearTimeout(timer)
        fail(error)
      })
      child.on('message', (message: any) => {
        if (
          message?.type === 'manager-ready' &&
          message.bootId === bootId &&
          message.version === expectedVersion
        ) {
          if (settled) return
          settled = true
          clearTimeout(timer)
          current = child
          currentRoot = root
          ready(child)
        } else if (
          message?.type === 'studio-update-restart' &&
          child === current &&
          !switching &&
          !stopping
        ) {
          void switchRelease(String(message.id ?? ''))
        }
      })
      child.once('exit', (code) => {
        children.delete(child)
        if (!settled) {
          settled = true
          clearTimeout(timer)
          fail(new Error(`Studio启动失败（退出码 ${code ?? 'signal'}）`))
        } else if (child === current && !intentional.has(child) && !switching) {
          void shutdown(code ?? 1)
        }
      })
    })
  }

  const sameRoot = (left: string | undefined, right: string | undefined) =>
    Boolean(left && right && resolve(left) === resolve(right))
  const childRunning = () => current && current.exitCode === null && current.signalCode === null

  function restoreActive(root: string) {
    if (!allowedRoot(root)) throw new Error('先前 Studio 版本目录不在受管安装位置')
    if (sameRoot(root, context.launcherRoot)) store.clearActive()
    else store.writeActive({
      packageRoot: root,
      version: versionAt(root),
      launcherVersion: context.launcherVersion,
    })
  }

  function commitRuntime(root: string, id: string): string | null {
    try {
      bundle.runBundleOperation(context, root, id, 'idle', root)
      bundle.runBundleOperation(context, root, id, 'commit', root)
    } catch (error: any) {
      if (bundle.readBundleTransaction(context)) throw error
      try {
        bundle.runBundleOperation(context, root, undefined, 'check', root)
      } catch (verifyError: any) {
        throw Object.assign(
          new Error(`随包事务已跨过提交点但最终校验失败，已禁止启动旧版本：${verifyError?.message ?? verifyError}`),
          { bundleFinalized: true },
        )
      }
      // journal 消失且候选校验通过，表示提交完成；只记录原清理告警。
      return String(error?.message ?? error)
    }
    try {
      bundle.runBundleOperation(context, root, undefined, 'check', root)
      return null
    } catch (error: any) {
      throw Object.assign(
        new Error(`随包事务已跨过提交点但最终校验失败，已禁止启动旧版本：${error?.message ?? error}`),
        { bundleFinalized: true },
      )
    }
  }

  /** 调用者持有更新锁；启动恢复与在线切换使用相同的激活、就绪和提交顺序。 */
  async function applyRelease(pending: InternalStudioJob, previousRoot: string, recovering = false) {
    let job = pending
    let oldStopped = !childRunning()
    let bundleEnabled = false
    let bundleCommitted = false
    try {
      const candidateRoot = job.candidateRoot
      if (!candidateRoot || !allowedRoot(candidateRoot) || !allowedRoot(previousRoot))
        throw new Error('没有可应用的 Studio 更新任务或可恢复的先前版本')
      if (versionAt(candidateRoot) !== job.to.replace(/^v/, '')) throw new Error('待应用版本与更新任务不一致')
      if (compareSemver(job.to, versionAt(previousRoot)) < 0)
        throw new Error('待应用版本低于当前运行版本，已取消自动重启')
      bundleEnabled = bundle.hasBundledRuntime(candidateRoot)
      const journal = bundleEnabled ? bundle.readBundleTransaction(context) : null
      if (bundleEnabled) {
        if (!journal || journal.id !== job.id ||
            !(recovering ? ['prepared', 'activated', 'committing'] : ['prepared']).includes(journal.phase))
          throw new Error('待应用版本缺少匹配的 SuperAgent 随包事务')
        if (journal.phase === 'prepared' || journal.phase === 'activated')
          bundle.runBundleOperation(context, candidateRoot, job.id, 'idle', candidateRoot)
      }
      job = record(job, 'restarting', '正在启动目标 Studio；SuperAgent 与 Studio 将作为同一事务切换。')
      if (current) await stopChild(current)
      oldStopped = true
      if (stopping) return
      if (journal?.phase === 'prepared')
        bundle.runBundleOperation(context, candidateRoot, job.id, 'activate', candidateRoot)
      const active = {
        packageRoot: candidateRoot,
        version: versionAt(candidateRoot),
        launcherVersion: context.launcherVersion,
        previousRoot,
        previousVersion: versionAt(previousRoot),
      }
      let warning: string | null = null
      if (journal?.phase === 'committing') {
        // 提交意图已持久化，备份可能已被部分清理；只能续完，不能启动旧运行包。
        store.writeActive(active)
        warning = commitRuntime(candidateRoot, job.id)
        bundleCommitted = true
      }
      await startChild(candidateRoot, true)
      if (stopping) return
      if (bundleEnabled && !bundleCommitted)
        bundle.runBundleOperation(context, candidateRoot, job.id, 'check', candidateRoot)
      store.writeActive(active)
      if (bundleEnabled && !bundleCommitted) {
        warning = commitRuntime(candidateRoot, job.id)
        bundleCommitted = true
      }
      record(job, 'done', '新版本与对应的内置 SuperAgent 已就绪，更新完成。', warning)
    } catch (error: any) {
      const detail = String(error?.message ?? error)
      const journal = bundleEnabled ? bundle.readBundleTransaction(context) : null
      if ((error as any)?.bundleFinalized) {
        try {
          record(job, 'failed', '运行包已跨过提交点但最终校验失败，已禁止继续启动或回滚。', detail)
        } finally {
          await shutdown(1)
        }
        return
      }
      if (bundleCommitted || (journal?.id === job.id && journal.phase === 'committing')) {
        // 保留新 active 和原事务供同一入口续完。绝不能把 committing 当作可回滚失败。
        try {
          record(job, bundleCommitted && childRunning() ? 'done' : 'restarting',
            bundleCommitted ? '运行包已提交；请使用原命令重试启动 Studio。' : '提交被中断；下次启动将继续完成同一事务。', detail)
        } catch (recordError) {
          console.error('Studio 更新状态写入失败：', recordError)
        }
        if (!bundleCommitted || !childRunning()) await shutdown(1)
        return
      }
      if (stopping) return
      try {
        if (oldStopped) {
          // 先持久化回滚意图，防止 journal 已删除、active 尚未修复时再次崩溃。
          job = record({ ...job, rollbackRoot: previousRoot }, 'restarting', '目标版本未就绪，正在恢复先前 Studio 和运行包。', detail)
          if (current && !sameRoot(currentRoot, previousRoot)) await stopChild(current)
        }
        if (journal?.id === job.id)
          bundle.recoverBundleTransaction(context, job.candidateRoot, job.id, false, job.candidateRoot)
        else if (journal) throw new Error('存在不属于本次更新的运行包事务，已保留现场')
        if (oldStopped) {
          restoreActive(previousRoot)
          await startChild(previousRoot, true)
          record({ ...job, rollbackRoot: undefined }, 'rolled-back', '新版或内置 SuperAgent 切换失败，已恢复先前版本。', detail)
        } else record(job, 'failed', '更新未应用，原 Studio 保持运行。', detail)
      } catch (rollbackError: any) {
        try {
          record(job, 'failed', '更新恢复未完成，请使用原启动命令重试。',
            `${detail}；恢复失败：${rollbackError?.message ?? rollbackError}`)
        } finally {
          await shutdown(1)
        }
      }
    }
  }

  async function switchRelease(id: string) {
    switching = true
    let unlock: (() => void) | undefined
    try {
      unlock = store.acquireLock(id)
      const pending = store.readJob()
      if (!pending || pending.id !== id || pending.phase !== 'ready') return
      await applyRelease(pending, currentRoot)
    } catch (error) {
      console.error('Studio 更新切换失败：', error)
      if (!childRunning()) await shutdown(1)
    } finally {
      unlock?.()
      switching = false
    }
  }

  const sigterm = () => {
    void shutdown(0)
  }
  options.signal?.addEventListener('abort', sigterm, { once: true })
  process.once('SIGINT', sigterm)
  process.once('SIGTERM', sigterm)
  // smoke 与外部托管器可用 IPC 优雅停止；Windows 直接终止父进程时子进程也会因 disconnect 退出。
  const parentMessage = (message: any) => {
    if (message?.type === 'manager-stop') void shutdown(0)
  }
  const parentDisconnect = () => {
    void shutdown(0)
  }
  if (process.send) {
    process.on('message', parentMessage)
    process.once('disconnect', parentDisconnect)
  }
  try {
    if (options.signal?.aborted) {
      await shutdown(0)
      return 0
    }
    let releaseStartup: (() => void) | undefined
    switching = true
    try {
      // 在启动任何 HTTP 子进程之前串行恢复，避免新 Studio 配上旧运行包。
      releaseStartup = store.acquireLock(randomUUID())
      let pending = store.readJob()
      let active = store.readActive()
      const interrupted = pending && !isStudioProcessAlive(pending.ownerPid) &&
        ['downloading', 'verifying', 'restarting'].includes(pending.phase)
      const staleReady = pending?.phase === 'ready' && compareSemver(pending.to, context.launcherVersion) < 0
      const staleActive = active && !selectStudioActive(context, active)
      if (interrupted || staleReady || staleActive) {
        active = store.readActive()
        if (active && !selectStudioActive(context, active)) {
          const staleRoot = active.packageRoot
          const hasLauncher = Boolean(active.launcherVersion)
          // 缺少归属信息的旧文件保持原样，不能让它覆盖当前入口。
          if (hasLauncher) store.clearActive()
          active = null
          if (pending?.phase === 'ready' && sameRoot(pending.candidateRoot, staleRoot))
            pending = record(pending, 'failed', '待应用版本与当前 CLI 入口不匹配，已取消。',
              hasLauncher ? '启动入口版本已更新，请重新检查更新' : '缺少启动入口版本，请重新检查更新')
        }
        if (staleReady && pending?.phase === 'ready')
          pending = record(pending, 'failed', '旧的待应用版本不属于当前启动入口，已取消。', '当前入口版本已更新，请重新检查更新')
        if (interrupted && pending && ['downloading', 'verifying'].includes(pending.phase))
          pending = record(pending, 'failed', '上次下载进程已退出，可重新更新。', '上次更新被中断')
      }
      active = selectStudioActive(context, active)
      let initialRoot = active?.packageRoot && allowedRoot(active.packageRoot) ? active.packageRoot : context.packageRoot
      let journal = bundle.readBundleTransaction(context)
      let handled = false
      const previousRoot = pending && sameRoot(initialRoot, pending.candidateRoot)
        ? (active?.previousRoot ?? context.launcherRoot)
        : initialRoot
      if (pending?.rollbackRoot) {
        if (!allowedRoot(pending.rollbackRoot)) throw new Error('更新回滚目录无效，已保留事务现场')
        if (journal && journal.id !== pending.id) throw new Error('存在不属于当前更新的 SuperAgent 事务')
        if (journal) bundle.recoverBundleTransaction(context, pending.candidateRoot, pending.id, false, pending.candidateRoot)
        restoreActive(pending.rollbackRoot)
        initialRoot = pending.rollbackRoot
        active = selectStudioActive(context, store.readActive())
        pending = record({ ...pending, rollbackRoot: undefined }, 'rolled-back', '已续完上次中断的回滚，正在启动先前版本。', pending.error)
        journal = null
      } else if (journal) {
        if (journal.id.startsWith('startup-') && journal.id !== pending?.id) {
          // 仅随包安装器可恢复它自己创建、且清单与当前入口完全匹配的启动事务。
          bundle.ensureStudioBundle(context, initialRoot, initialRoot)
          journal = bundle.readBundleTransaction(context)
          if (journal) throw new Error('启动随包事务尚未恢复完成')
        } else {
          if (!pending || pending.id !== journal.id)
            throw new Error('SuperAgent 未决事务不属于当前 Studio 更新任务，已保留现场')
          const candidateRoot = pending.candidateRoot
          if (!candidateRoot || !allowedRoot(candidateRoot) || !bundle.hasBundledRuntime(candidateRoot) ||
              versionAt(candidateRoot) !== pending.to.replace(/^v/, ''))
            throw new Error('未决更新缺少匹配的候选 Studio，拒绝启动不一致版本')
          if (journal.phase === 'committing' && (staleReady || staleActive)) {
            commitRuntime(candidateRoot, pending.id)
            pending = record(pending, 'done', '已续完先前运行包提交，将按当前 CLI 入口启动。')
            journal = null
          } else if (!staleReady && !staleActive &&
                     (journal.phase === 'committing' || ['ready', 'restarting'].includes(pending.phase)) &&
                     ['prepared', 'activated', 'committing'].includes(journal.phase)) {
            await applyRelease(pending, previousRoot, true)
            handled = true
          } else {
            pending = record({ ...pending, rollbackRoot: previousRoot }, 'restarting', '正在清理未完成的运行包预备或回滚事务。', pending.error)
            bundle.recoverBundleTransaction(context, candidateRoot, pending.id, false, candidateRoot)
            restoreActive(previousRoot)
            initialRoot = previousRoot
            active = selectStudioActive(context, store.readActive())
            pending = record({ ...pending, rollbackRoot: undefined }, 'rolled-back', '未完成的更新已清理，当前保持先前版本。', pending.error)
            journal = null
          }
        }
      }
      if (!handled && !stopping) {
        const candidateSelected = pending && sameRoot(initialRoot, pending.candidateRoot) &&
          ['ready', 'restarting'].includes(pending.phase)
        if (candidateSelected && bundle.hasBundledRuntime(initialRoot)) {
          // 无 journal 可能是 commit 后结算前退出；只接受已经匹配的运行包，不能重新安装来猜测成功。
          bundle.runBundleOperation(context, initialRoot, undefined, 'check', initialRoot)
        } else {
          if (pending?.phase === 'ready' && pending.candidateRoot && bundle.hasBundledRuntime(pending.candidateRoot))
            pending = record(pending, 'failed', '待应用版本缺少运行包事务，请重新准备更新。', 'SuperAgent 随包事务缺失')
          bundle.ensureStudioBundle(context, initialRoot, initialRoot)
        }
        if (pending?.phase === 'restarting')
          pending = record(pending, 'restarting', '正在确认上次重启后的 Studio 与运行包状态。', pending.error)
        try {
          await startChild(initialRoot)
          if (pending && (candidateSelected || (interrupted && pending.phase === 'restarting'))) {
            const applied = sameRoot(initialRoot, pending.candidateRoot) && versionAt(initialRoot) === pending.to.replace(/^v/, '')
            record(pending, applied ? 'done' : 'rolled-back',
              applied ? '目标 Studio 和随包运行包已启动并生效。' : '上次更新被中断，当前已恢复先前版本。',
              applied ? null : '上次重启未完成')
          }
        } catch (error: any) {
          // 已提交的随包运行包没有可恢复备份；不能擅自用旧代码打开可能已迁移的数据。
          if (bundle.hasBundledRuntime(initialRoot)) throw error
          const fallback = active?.previousRoot && allowedRoot(active.previousRoot) ? active.previousRoot : context.launcherRoot
          if (sameRoot(initialRoot, fallback) || stopping) throw error
          restoreActive(fallback)
          await startChild(fallback, true)
          if (pending) record(pending, 'rolled-back', '上次安装版本无法启动，已恢复先前 Studio。', String(error?.message ?? error))
        }
      }
    } finally {
      releaseStartup?.()
      switching = false
    }
    return await finished
  } catch (error: any) {
    console.error(startupFailure(context, String(error?.message ?? error)))
    await shutdown(1)
    return 1
  } finally {
    process.removeListener('SIGINT', sigterm)
    process.removeListener('SIGTERM', sigterm)
    process.removeListener('message', parentMessage)
    process.removeListener('disconnect', parentDisconnect)
    options.signal?.removeEventListener('abort', sigterm)
  }
}
