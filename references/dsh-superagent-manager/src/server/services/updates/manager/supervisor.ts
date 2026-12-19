import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { type ManagerContext, selectManagerActive } from './context.js'
import { compareSemver } from '../semver.js'
import { createManagerStore, isManagerProcessAlive, type InternalManagerJob } from './store.js'

interface SupervisorOptions {
  readyTimeoutMs?: number
  stopTimeoutMs?: number
  stdio?: 'inherit' | 'ignore'
  signal?: AbortSignal
}

/** CLI 是稳定启动入口；仅替换它管理的 HTTP 子进程，不操作 DSH/Profile 进程。 */
export async function runManagerSupervisor(
  context: ManagerContext,
  options: SupervisorOptions = {},
): Promise<number> {
  const store = createManagerStore(context.storeDir)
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
    job: InternalManagerJob,
    phase: InternalManagerJob['phase'],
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
    if (!allowedRoot(root)) return Promise.reject(new Error('管理台版本目录不在受管安装位置'))
    const expectedVersion = versionAt(root)
    const bootId = randomUUID()
    const child = spawn(process.execPath, [join(root, 'dist', 'server', 'index.mjs')], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DSH_SAM_LAUNCH_PACKAGE: context.launcherRoot,
        DSH_SAM_PACKAGE_ROOT: root,
        DSH_SAM_MANAGER_STORE: context.storeDir,
        DSH_SAM_SUPERVISED: '1',
        DSH_SAM_SKIP_STARTUP_CLEANUP: skipStartupCleanup ? '1' : '',
        DSH_SAM_BOOT_ID: bootId,
        DSH_SAM_WSL_DISTRO: context.wslDistro,
        DSH_SA_BASE: context.runtimeRoot,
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
      const timer = setTimeout(() => reject(new Error('新版管理台启动超时')), readyTimeout)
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
          message?.type === 'manager-update-restart' &&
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
          fail(new Error(`管理台启动失败（退出码 ${code ?? 'signal'}）`))
        } else if (child === current && !intentional.has(child) && !switching) {
          void shutdown(code ?? 1)
        }
      })
    })
  }

  async function switchRelease(id: string) {
    switching = true
    let unlock: (() => void) | undefined
    let job: InternalManagerJob | null = null
    const previousRoot = currentRoot
    const previousVersion = versionAt(previousRoot)
    let oldStopped = false
    try {
      unlock = store.acquireLock(id)
      const pending = store.readJob()
      if (!pending || pending.id !== id || pending.phase !== 'ready') return
      job = pending
      if (!job.candidateRoot || !allowedRoot(job.candidateRoot)) {
        throw new Error('没有可应用的管理台更新任务')
      }
      const candidateRoot = job.candidateRoot
      if (versionAt(candidateRoot) !== job.to.replace(/^v/, '')) throw new Error('待应用版本与更新任务不一致')
      if (compareSemver(job.to, versionAt(currentRoot)) < 0)
        throw new Error('待应用版本低于当前运行版本，已取消自动重启')
      job = record(job, 'restarting', '正在重启管理台，运行中的 Profile 保持运行。')
      if (current) await stopChild(current)
      oldStopped = true
      if (stopping) return
      await startChild(candidateRoot, true)
      if (stopping) return
      store.writeActive({
        packageRoot: candidateRoot,
        version: versionAt(candidateRoot),
        launcherVersion: context.launcherVersion,
        previousRoot,
        previousVersion,
      })
      job = record(job, 'done', '新版本已就绪，更新完成。')
    } catch (error: any) {
      const detail = String(error?.message ?? error)
      if (!job) return
      if (oldStopped && !stopping) {
        try {
          if (current && currentRoot !== previousRoot) await stopChild(current)
          await startChild(previousRoot, true)
          if (resolve(previousRoot) === resolve(context.launcherRoot)) store.clearActive()
          else
            store.writeActive({
              packageRoot: previousRoot,
              version: previousVersion,
              launcherVersion: context.launcherVersion,
            })
          record(job, 'rolled-back', '新版启动失败，已恢复先前管理台。', detail)
        } catch (rollbackError: any) {
          record(
            job,
            'failed',
            '新版和旧版启动均未成功，请使用原启动命令重试。',
            `${detail}；恢复失败：${rollbackError?.message ?? rollbackError}`,
          )
          void shutdown(1)
        }
      } else if (!stopping) record(job, 'failed', '更新未应用，原管理台保持运行。', detail)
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
    let interruptedStartup: InternalManagerJob | null = null
    let releaseStartup: (() => void) | undefined
    try {
      const pending = store.readJob()
      let active = store.readActive()
      const latest = store.readJob()
      const staleReady =
        latest?.phase === 'ready' &&
        latest.candidateRoot &&
        (compareSemver(latest.to, context.launcherVersion) < 0 ||
          resolve(latest.candidateRoot) === resolve(context.launcherRoot))
      const interrupted =
        pending &&
        !isManagerProcessAlive(pending.ownerPid) &&
        ['downloading', 'verifying', 'restarting'].includes(pending.phase)
      const staleActive =
        active && !selectManagerActive(context, active) && (Boolean(active.launcherVersion) || latest?.phase === 'ready')
      if (interrupted || staleReady || staleActive) {
        releaseStartup = store.acquireLock(pending?.id ?? randomUUID())
        active = store.readActive()
        let currentJob = store.readJob()
        if (active && !selectManagerActive(context, active)) {
          const staleRoot = resolve(active.packageRoot)
          const hasLauncher = Boolean(active.launcherVersion)
          // 归属不明时保留原文件，仅取消指向它的待应用任务。
          if (hasLauncher) store.clearActive()
          active = null
          if (
            currentJob?.phase === 'ready' &&
            currentJob.candidateRoot &&
            resolve(currentJob.candidateRoot) === staleRoot
          ) {
            currentJob = record(
              currentJob,
              'failed',
              '待应用版本与当前 CLI 入口不匹配，已取消。',
              hasLauncher ? '启动入口版本已更新，请重新检查更新' : '缺少启动入口版本，请重新检查更新',
            )
          }
        }
        if (
          staleReady &&
          currentJob?.phase === 'ready' &&
          currentJob.id === latest?.id &&
          compareSemver(currentJob.to, context.launcherVersion) < 0
        ) {
          currentJob = record(
            currentJob,
            'failed',
            '旧的待应用版本不属于当前启动入口，已取消。',
            '当前入口版本已更新，请重新检查更新',
          )
        }
        if (interrupted && currentJob?.id === pending.id) {
          if (pending.phase === 'restarting') {
            interruptedStartup = { ...pending, ownerPid: process.pid }
            store.writeJob(interruptedStartup)
          } else record(pending, 'failed', '上次下载进程已退出，可重新更新。', '上次更新被中断')
        }
      }
      active = selectManagerActive(context, active)
      const initialRoot =
        active?.packageRoot && allowedRoot(active.packageRoot) ? active.packageRoot : context.packageRoot
      try {
        await startChild(initialRoot)
        if (interruptedStartup) {
          const applied =
            interruptedStartup.candidateRoot &&
            resolve(initialRoot) === resolve(interruptedStartup.candidateRoot) &&
            versionAt(initialRoot) === interruptedStartup.to.replace(/^v/, '')
          record(
            interruptedStartup,
            applied ? 'done' : 'rolled-back',
            applied ? '已恢复启动目标版本。' : '上次更新被中断，当前已恢复先前版本。',
            applied ? null : '上次重启未完成',
          )
        }
        const prepared = store.readJob()
        if (
          prepared?.phase === 'ready' &&
          prepared.candidateRoot &&
          resolve(initialRoot) === resolve(prepared.candidateRoot) &&
          versionAt(initialRoot) === prepared.to.replace(/^v/, '')
        ) {
          const unlock = store.acquireLock(prepared.id)
          try {
            record(prepared, 'done', '通过正式升级命令安装的新版本已启动并生效。')
          } finally {
            unlock()
          }
        }
      } catch (error: any) {
        const fallback =
          active?.previousRoot && allowedRoot(active.previousRoot)
            ? active.previousRoot
            : context.launcherRoot
        if (resolve(initialRoot) === resolve(fallback) || stopping) throw error
        await startChild(fallback, true)
        if (resolve(fallback) === resolve(context.launcherRoot)) store.clearActive()
        else
          store.writeActive({
            packageRoot: fallback,
            version: versionAt(fallback),
            launcherVersion: context.launcherVersion,
          })
        const job = store.readJob()
        if (job)
          record(
            job,
            'rolled-back',
            '上次安装版本无法启动，已恢复先前管理台。',
            String(error?.message ?? error),
          )
      }
    } finally {
      releaseStartup?.()
    }
    return await finished
  } catch (error: any) {
    console.error(`管理台启动失败：${error?.message ?? error}`)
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
