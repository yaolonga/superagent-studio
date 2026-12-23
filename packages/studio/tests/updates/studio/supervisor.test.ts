import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readStudioContext } from '../../../src/server/services/updates/studio/context.js'
import {
  createStudioStore,
  type InternalStudioJob,
} from '../../../src/server/services/updates/studio/store.js'
import * as managerStores from '../../../src/server/services/updates/studio/store.js'
import type { BundleJournal } from '../../../src/server/services/updates/studio/bundle.js'
import { runManagerSupervisor } from '../../../src/server/services/updates/studio/supervisor.js'

const fixtures: string[] = []
const running: { controller: AbortController; promise: Promise<number> }[] = []
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms))

async function until(check: () => boolean, timeout = 8000) {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error('TEMP 启动器未在预期时间内完成')
    await delay(30)
  }
}

const childSource = `
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const pkg = JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
appendFileSync(join(root,'started'), JSON.stringify({pid:process.pid,version:pkg.version,root:process.env.SUPERAGENT_STUDIO_HOME,port:process.env.PORT,host:process.env.HOST,store:process.env.SUPERAGENT_MANAGER_MANAGER_STORE,launcher:process.env.SUPERAGENT_MANAGER_LAUNCH_PACKAGE,distro:process.env.SUPERAGENT_MANAGER_WSL_DISTRO,user:process.env.SUPERAGENT_MANAGER_WSL_USER,token:process.env.PM_TOKEN})+'\\n');
process.on('message', m => {if(m?.type==='manager-stop') process.exit(0)});
process.on('disconnect',()=>process.exit(0));
if (existsSync(join(root,'fail'))) process.exit(12);
if (!existsSync(join(root,'no-ready'))) process.send({type:'manager-ready',bootId:process.env.SUPERAGENT_MANAGER_BOOT_ID,version:pkg.version});
let requested = '';
setInterval(()=>{const path=join(root,'request');if(existsSync(path)){const id=readFileSync(path,'utf8');if(id!==requested){requested=id;process.send({type:'studio-update-restart',id})}}},20);
`

function packageFixture(root: string, version: string) {
  mkdirSync(join(root, 'dist', 'server'), { recursive: true })
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: '@superagent-studio/studio', version, studioUpdateProtocol: 1 }),
  )
  writeFileSync(join(root, 'dist', 'server', 'index.mjs'), childSource)
}

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'manager-supervisor-'))
  fixtures.push(base)
  const launcher = join(base, "original install's folder")
  const storeDir = join(base, 'control')
  packageFixture(launcher, '0.3.0')
  const context = readStudioContext({
    packageRoot: launcher,
    launcherRoot: launcher,
    storeDir,
    runtimeRoot: '/isolated/custom runtime',
    port: 38123,
    host: '0.0.0.0',
    wslDistro: 'test-distro',
  })
  const store = createStudioStore(storeDir)
  const candidate = join(storeDir, 'releases', randomUUID(), 'package')
  packageFixture(candidate, '0.4.0')
  const job: InternalStudioJob = {
    id: randomUUID(),
    phase: 'ready',
    from: '0.3.0',
    to: '0.4.0',
    tag: 'v0.4.0',
    repo: 'isolated/manager',
    candidateRoot: candidate,
    ownerPid: process.pid,
    startedAt: new Date().toISOString(),
    endedAt: null,
    log: '',
    error: null,
  }
  return { base, launcher, candidate, context, store, job }
}

function launch(
  context: ReturnType<typeof readStudioContext>,
  options: Parameters<typeof runManagerSupervisor>[1] = {},
) {
  const controller = new AbortController()
  const promise = runManagerSupervisor(context, {
    ...options,
    bundleOperations: {
      hasBundledRuntime: () => false,
      readBundleTransaction: () => null,
      ensureStudioBundle: () => {},
      ...options.bundleOperations,
    },
    signal: controller.signal,
    stdio: 'ignore',
    readyTimeoutMs: 1000,
    stopTimeoutMs: 250,
  })
  running.push({ controller, promise })
  return { controller, promise }
}

beforeEach(() => {
  vi.stubEnv('PM_TOKEN', 'fixture-only-token')
})

afterEach(async () => {
  for (const instance of running.splice(0)) {
    instance.controller.abort()
    await instance.promise
  }
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('Studio 启动失败的操作提示', () => {
  it('列出受影响的项目，保留自定义运行目录和 WSL 发行版，避免误停其他项目', async () => {
    const f = fixture()
    mkdirSync(join(f.launcher, 'src', 'server'), { recursive: true })
    writeFileSync(join(f.launcher, 'src', 'server', 'cli.ts'), '')
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    const reason = 'Studio 内置 SuperAgent prepare 失败：请先停止运行中或已启用自动恢复的 Profile：alpha, beta-2'
    const { promise } = launch(f.context, { bundleOperations: { ensureStudioBundle: () => { throw new Error(reason) } } })
    expect(await promise).toBe(1)
    const message = stderr.mock.calls.flat().join('\n')
    const target = "--root '/isolated/custom runtime' --wsl-distro test-distro"
    expect(message).toContain(`node packages/studio/dist/server/cli.mjs project list ${target}`)
    for (const name of ['alpha', 'beta-2']) expect(message).toContain(`project stop ${name} ${target}`)
    expect(message).toContain('pnpm studio:build:start')
    expect(message).toContain(reason)
    expect(message).not.toMatch(/--all|fixture-only-token/)
    expect(existsSync(join(f.launcher, 'started'))).toBe(false)
  })

  it.each(['运行包缺失、损坏或不匹配', '请先停止运行中或已启用自动恢复的 Profile：--all'])(
    '不为未知故障或非法项目名生成停服命令：%s', async (reason) => {
      const f = fixture()
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { promise } = launch(f.context, { bundleOperations: { ensureStudioBundle: () => { throw new Error(reason) } } })
      expect(await promise).toBe(1)
      const message = stderr.mock.calls.flat().join('\n')
      expect(message).toContain(reason)
      expect(message).not.toMatch(/cli\.mjs project stop/)
    },
  )
})

describe('原生子进程中的 Studio Release 切换', () => {
  it('新版本 ready 后才提交 active，保留启动环境并停止旧进程', async () => {
    const f = fixture()
    vi.stubEnv('SUPERAGENT_MANAGER_WSL_USER', 'fixture-user')
    const instance = launch(f.context)
    await until(() => existsSync(join(f.launcher, 'started')))
    f.store.writeJob(f.job)
    writeFileSync(join(f.launcher, 'request'), f.job.id)
    await until(() => f.store.readJob()?.phase === 'done')
    expect(f.store.readActive()).toMatchObject({
      packageRoot: f.candidate,
      version: '0.4.0',
      launcherVersion: '0.3.0',
      previousRoot: f.launcher,
    })
    const observed = JSON.parse(readFileSync(join(f.candidate, 'started'), 'utf8').trim())
    expect(observed).toMatchObject({
      root: '/isolated/custom runtime',
      port: '38123',
      host: '0.0.0.0',
      launcher: f.launcher,
      store: f.context.storeDir,
      distro: 'test-distro',
      user: 'fixture-user',
      token: 'fixture-only-token',
    })
    instance.controller.abort()
    expect(await instance.promise).toBe(0)
    expect(() => process.kill(observed.pid, 0)).toThrow()
  })

  it.each(['fail', 'no-ready'])('新版%s时自动启动旧版，失败候选不会成为active', async (failure) => {
    const f = fixture()
    writeFileSync(join(f.candidate, failure), '')
    launch(f.context)
    await until(() => existsSync(join(f.launcher, 'started')))
    f.store.writeJob(f.job)
    writeFileSync(join(f.launcher, 'request'), f.job.id)
    await until(() => f.store.readJob()?.phase === 'rolled-back')
    expect(f.store.readActive()).toBeNull()
    expect(f.store.readJob()?.error).toMatch(failure === 'fail' ? /退出码 12/ : /启动超时/)
    expect(readFileSync(join(f.launcher, 'started'), 'utf8').trim().split('\n')).toHaveLength(2)
    await delay(100)
    expect(f.store.readJob()?.phase).toBe('rolled-back')
  })

  it('重启被中断且仍启动旧active时结算为rolled-back，不把旧版误报成目标已安装', async () => {
    const f = fixture()
    const old = join(f.context.storeDir, 'releases', randomUUID(), 'package')
    packageFixture(old, '0.3.1')
    f.store.writeActive({ packageRoot: old, version: '0.3.1', launcherVersion: '0.3.0', previousRoot: f.launcher })
    f.store.writeJob({ ...f.job, phase: 'restarting', from: '0.3.1', ownerPid: 999_999_999 })
    launch(f.context)
    await until(() => f.store.readJob()?.phase === 'rolled-back')
    expect(f.store.readActive()?.packageRoot).toBe(old)
    expect(f.store.readJob()?.to).toBe('0.4.0')
    expect(existsSync(join(f.candidate, 'started'))).toBe(false)
  })

  it('已提交目标active但结算前进程退出，下次确认实际目标就绪后完成记录', async () => {
    const f = fixture()
    f.store.writeActive({ packageRoot: f.candidate, version: '0.4.0', launcherVersion: '0.3.0', previousRoot: f.launcher })
    f.store.writeJob({ ...f.job, phase: 'restarting', ownerPid: 999_999_999 })
    launch(f.context)
    await until(() => f.store.readJob()?.phase === 'done')
    expect(f.store.readActive()?.packageRoot).toBe(f.candidate)
  })

  it('正式升级命令预选的ready版本启动成功后结算done，避免永久阻止后续配置操作', async () => {
    const f = fixture()
    f.store.writeActive({ packageRoot: f.candidate, version: '0.4.0', launcherVersion: '0.3.0', previousRoot: f.launcher })
    f.store.writeJob({ ...f.job, phase: 'ready', ownerPid: 999_999_999 })
    launch(f.context)
    await until(() => f.store.readJob()?.phase === 'done')
    expect(f.store.readJob()?.error).toBeNull()
    expect(f.store.readActive()?.packageRoot).toBe(f.candidate)
  })

  it('通过npm升级入口后忽略旧active，并取消对应ready任务', async () => {
    const f = fixture()
    f.store.writeActive({ packageRoot: f.candidate, version: '0.4.0', launcherVersion: '0.3.0', previousRoot: f.launcher })
    f.store.writeJob(f.job)
    packageFixture(f.launcher, '0.5.0')
    const context = readStudioContext({ ...f.context, launcherVersion: '0.5.0' })
    launch(context)
    await until(() => existsSync(join(f.launcher, 'started')))
    expect(f.store.readActive()).toBeNull()
    expect(f.store.readJob()).toMatchObject({
      phase: 'failed',
      error: expect.stringContaining('入口版本已更新'),
    })
    expect(existsSync(join(f.candidate, 'started'))).toBe(false)
    await until(() => !existsSync(join(f.context.storeDir, 'install.lock')))
  })

  it.each([true, false])('缺少入口版本时保留原记录，跳过更高版本且不阻塞后续更新，存在待应用任务 %s', async ready => {
    const f = fixture()
    const path = join(f.context.storeDir, 'active.json')
    const record = JSON.stringify({ packageRoot: f.candidate, version: '0.4.0', previousRoot: f.launcher })
    writeFileSync(path, record)
    if (ready) f.store.writeJob(f.job)
    launch(f.context)
    await until(() => existsSync(join(f.launcher, 'started')))
    expect(readFileSync(path, 'utf8')).toBe(record)
    expect(existsSync(join(f.candidate, 'started'))).toBe(false)
    expect(f.store.readJob()?.phase).toBe(ready ? 'failed' : undefined)
    await until(() => !existsSync(join(f.context.storeDir, 'install.lock')))
  })

  it('预选版本启动失败时回滚到已安装版本，并保留启动入口版本', async () => {
    const f = fixture()
    const previousRoot = join(f.context.storeDir, 'releases', randomUUID(), 'package')
    packageFixture(previousRoot, '0.3.1')
    f.store.writeActive({ packageRoot: f.candidate, version: '0.4.0', launcherVersion: '0.3.0', previousRoot })
    f.store.writeJob(f.job)
    writeFileSync(join(f.candidate, 'fail'), '')
    launch(f.context)
    await until(() => f.store.readJob()?.phase === 'rolled-back')
    expect(f.store.readActive()).toMatchObject({ packageRoot: previousRoot, version: '0.3.1', launcherVersion: '0.3.0' })
  })

  it('无active且入口已升级时取消旧ready，阻止旧版本锁住配置并降级重启', async () => {
    const f = fixture()
    f.store.writeJob(f.job)
    packageFixture(f.launcher, '0.5.0')
    const context = readStudioContext({ ...f.context, launcherVersion: '0.5.0' })
    launch(context)
    await until(() => f.store.readJob()?.phase === 'failed' || existsSync(join(f.launcher, 'started')))
    expect(f.store.readJob()).toMatchObject({
      phase: 'failed',
      error: expect.stringContaining('当前入口版本已更新'),
    })
    expect(existsSync(join(f.candidate, 'started'))).toBe(false)
    writeFileSync(join(f.candidate, 'request'), f.job.id)
    await delay(150)
    expect(f.store.readJob()?.phase).toBe('failed')
    expect(existsSync(join(f.candidate, 'started'))).toBe(false)
  }, 10_000)

  it('入口不变时保留已有active并正常结算，不清理其他待应用版本', async () => {
    const f = fixture()
    f.store.writeActive({
      packageRoot: f.candidate,
      version: '0.4.0',
      launcherVersion: '0.3.0',
      previousRoot: f.launcher,
    })
    f.store.writeJob(f.job)
    launch(f.context)
    await until(() => f.store.readJob()?.phase === 'done')
    expect(f.store.readActive()).toMatchObject({ packageRoot: f.candidate, launcherVersion: '0.3.0' })
    expect(existsSync(join(f.launcher, 'started'))).toBe(false)
  })

  it('启动恢复持锁后读取active失败仍释放锁，后续命令可以重试', async () => {
    const f = fixture()
    f.store.writeJob({ ...f.job, phase: 'restarting', ownerPid: 999_999_999 })
    const originalCreate = managerStores.createStudioStore
    vi.spyOn(managerStores, 'createStudioStore').mockImplementationOnce((directory) => {
      const store = originalCreate(directory)
      let reads = 0
      return {
        ...store,
        readActive: () => {
          if (++reads === 2) throw new Error('fixture active read failure')
          return store.readActive()
        },
      }
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const instance = launch(f.context)
    expect(await instance.promise).toBe(1)
    expect(existsSync(join(f.context.storeDir, 'install.lock'))).toBe(false)
    const unlock = f.store.acquireLock(randomUUID())
    unlock()
  })
})

function bundleFixture(f: ReturnType<typeof fixture>, phase: BundleJournal['phase'] | null = 'prepared') {
  const state = {
    journal: phase ? { schema: 1, id: f.job.id, phase, oldExists: true, target: { studioVersion: '0.4.0' } } as BundleJournal : null,
    runtimeVersion: phase === 'activated' || phase === 'committing' ? '0.4.0' : '0.3.0',
    calls: [] as string[],
    failCommit: false,
    warnAfterCommit: false,
    failCheck: false,
    failIdle: false,
  }
  const operations: NonNullable<Parameters<typeof runManagerSupervisor>[1]>['bundleOperations'] = {
    hasBundledRuntime: () => true,
    readBundleTransaction: () => state.journal,
    ensureStudioBundle: vi.fn(),
    runBundleOperation: vi.fn((_context, root, id, operation, toolRoot) => {
      state.calls.push(operation)
      expect(toolRoot).toBe(root)
      if (operation === 'idle' && state.failIdle) throw new Error('请先手动停止 Profile')
      if (operation === 'activate') {
        expect(state.journal).toMatchObject({ id, phase: 'prepared' })
        state.journal!.phase = 'activated'
        state.runtimeVersion = '0.4.0'
      }
      if (operation === 'check') {
        expect(state.runtimeVersion).toBe('0.4.0')
        if (id) expect(state.journal).toMatchObject({ id, phase: 'activated' })
        if (state.failCheck) throw new Error('运行包检查失败')
      }
      if (operation === 'commit') {
        expect(f.store.readActive()?.packageRoot).toBe(f.candidate)
        expect(state.journal?.id).toBe(id)
        state.journal!.phase = 'committing'
        if (state.failCommit) throw new Error('提交清理被中断')
        state.journal = null
        if (state.warnAfterCommit) throw new Error('journal 已删除，目录同步告警')
      }
    }),
    recoverBundleTransaction: vi.fn((_context, _root, id, commit) => {
      state.calls.push('idle')
      if (state.failIdle) throw new Error('请先手动停止 Profile')
      state.calls.push(commit ? 'recover-commit' : 'rollback')
      expect(state.journal?.id).toBe(id)
      expect(commit).toBe(false)
      expect(state.journal?.phase).not.toBe('committing')
      state.runtimeVersion = '0.3.0'
      state.journal = null
    }),
  }
  return { state, options: { bundleOperations: operations }, operations }
}

function selectCandidate(f: ReturnType<typeof fixture>) {
  f.store.writeActive({
    packageRoot: f.candidate,
    version: '0.4.0',
    launcherVersion: '0.3.0',
    previousRoot: f.launcher,
    previousVersion: '0.3.0',
  })
}

describe('Studio 与内置运行包的统一事务', () => {
  it('在线切换按 idle、activate、就绪检查、commit 的顺序完成', async () => {
    const f = fixture()
    const b = bundleFixture(f, null)
    launch(f.context, b.options)
    await until(() => existsSync(join(f.launcher, 'started')))
    b.state.journal = { schema: 1, id: f.job.id, phase: 'prepared', oldExists: true, target: {} }
    f.store.writeJob(f.job)
    writeFileSync(join(f.launcher, 'request'), f.job.id)
    await until(() => f.store.readJob()?.phase === 'done')
    expect(existsSync(join(f.candidate, 'started'))).toBe(true)
    expect(b.state.calls).toEqual(['idle', 'activate', 'check', 'idle', 'commit', 'check'])
    expect(b.state.journal).toBeNull()
    expect(f.store.readActive()?.packageRoot).toBe(f.candidate)
  })

  it('CLI ready + 预选 active + prepared 在下次启动激活并提交，不遗留 journal', async () => {
    const f = fixture()
    const b = bundleFixture(f)
    selectCandidate(f)
    f.store.writeJob({ ...f.job, ownerPid: 999_999_999 })
    launch(f.context, b.options)
    await until(() => f.store.readJob()?.phase === 'done')
    expect(b.state.calls).toEqual(['idle', 'activate', 'check', 'idle', 'commit', 'check'])
    expect(b.state.runtimeVersion).toBe('0.4.0')
    expect(b.state.journal).toBeNull()
    expect(existsSync(join(f.launcher, 'started'))).toBe(false)
    expect(existsSync(join(f.candidate, 'started'))).toBe(true)
  })

  it('已激活但尚未写 active 时退出，启动恢复同一候选而不是旧 Studio', async () => {
    const f = fixture()
    const b = bundleFixture(f, 'activated')
    f.store.writeJob({ ...f.job, phase: 'restarting', ownerPid: 999_999_999 })
    launch(f.context, b.options)
    await until(() => f.store.readJob()?.phase === 'done')
    expect(b.state.calls).toEqual(['idle', 'check', 'idle', 'commit', 'check'])
    expect(f.store.readActive()?.packageRoot).toBe(f.candidate)
    expect(existsSync(join(f.launcher, 'started'))).toBe(false)
  })

  it.each(['fail', 'no-ready'])('activated 候选%s时先回滚运行包再启动先前 Studio', async failure => {
    const f = fixture()
    const b = bundleFixture(f, 'activated')
    selectCandidate(f)
    f.store.writeJob({ ...f.job, phase: 'restarting', ownerPid: 999_999_999 })
    writeFileSync(join(f.candidate, failure), '')
    launch(f.context, b.options)
    await until(() => f.store.readJob()?.phase === 'rolled-back')
    expect(b.state.calls).toEqual(['idle', 'idle', 'rollback'])
    expect(b.state.runtimeVersion).toBe('0.3.0')
    expect(f.store.readActive()).toBeNull()
    expect(f.store.readJob()?.rollbackRoot).toBeUndefined()
    expect(existsSync(join(f.launcher, 'started'))).toBe(true)
  })

  it('committing 在启动候选前续完原 ID 的提交，绝不回滚', async () => {
    const f = fixture()
    const b = bundleFixture(f, 'committing')
    selectCandidate(f)
    f.store.writeJob({ ...f.job, phase: 'restarting', ownerPid: 999_999_999 })
    launch(f.context, b.options)
    await until(() => f.store.readJob()?.phase === 'done')
    expect(b.state.calls).toEqual(['idle', 'commit', 'check'])
    expect(b.operations.recoverBundleTransaction).not.toHaveBeenCalled()
    expect(b.state.journal).toBeNull()
    expect(existsSync(join(f.launcher, 'started'))).toBe(false)
  })

  it('committing 再次失败时保留 active 与 journal，拒绝启动旧版本', async () => {
    const f = fixture()
    const b = bundleFixture(f, 'committing')
    b.state.failCommit = true
    selectCandidate(f)
    f.store.writeJob({ ...f.job, phase: 'restarting', ownerPid: 999_999_999 })
    const instance = launch(f.context, b.options)
    expect(await instance.promise).toBe(1)
    expect(b.state.calls).toEqual(['idle', 'commit'])
    expect(b.state.journal?.phase).toBe('committing')
    expect(f.store.readActive()?.packageRoot).toBe(f.candidate)
    expect(f.store.readJob()?.phase).toBe('restarting')
    expect(existsSync(join(f.launcher, 'started'))).toBe(false)
    expect(existsSync(join(f.candidate, 'started'))).toBe(false)
    expect(existsSync(join(f.context.storeDir, 'install.lock'))).toBe(false)
  })

  it('运行包校验失败时恢复两边，不能提交损坏的候选', async () => {
    const f = fixture()
    const b = bundleFixture(f)
    b.state.failCheck = true
    selectCandidate(f)
    f.store.writeJob(f.job)
    launch(f.context, b.options)
    await until(() => f.store.readJob()?.phase === 'rolled-back')
    expect(b.state.calls).toEqual(['idle', 'activate', 'check', 'idle', 'rollback'])
    expect(b.state.runtimeVersion).toBe('0.3.0')
    expect(f.store.readActive()).toBeNull()
  })

  it.each(['preparing', 'prepared', 'restoring'] as const)('无 ready 任务的 %s 事务仅回滚，不运行候选', async phase => {
    const f = fixture()
    const b = bundleFixture(f, phase)
    f.store.writeJob({ ...f.job, phase: 'verifying', ownerPid: 999_999_999 })
    launch(f.context, b.options)
    await until(() => f.store.readJob()?.phase === 'rolled-back' && existsSync(join(f.launcher, 'started')))
    expect(b.state.calls).toEqual(['idle', 'rollback'])
    expect(b.state.journal).toBeNull()
    expect(existsSync(join(f.candidate, 'started'))).toBe(false)
  })

  it('其他任务的 journal 原样保留并拒绝启动，不猜测归属', async () => {
    const f = fixture()
    const b = bundleFixture(f)
    b.state.journal!.id = randomUUID()
    f.store.writeJob(f.job)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const instance = launch(f.context, b.options)
    expect(await instance.promise).toBe(1)
    expect(b.state.calls).toEqual([])
    expect(b.state.journal).not.toBeNull()
    expect(existsSync(join(f.launcher, 'started'))).toBe(false)
    expect(existsSync(join(f.candidate, 'started'))).toBe(false)
  })

  it('journal 已回滚删除但 active 还未修复时，使用持久化回滚意图恢复旧版本', async () => {
    const f = fixture()
    const b = bundleFixture(f, null)
    selectCandidate(f)
    f.store.writeJob({ ...f.job, phase: 'restarting', rollbackRoot: f.launcher, ownerPid: 999_999_999 })
    launch(f.context, b.options)
    await until(() => f.store.readJob()?.phase === 'rolled-back' && existsSync(join(f.launcher, 'started')))
    expect(b.state.calls).toEqual([])
    expect(f.store.readActive()).toBeNull()
    expect(f.store.readJob()?.rollbackRoot).toBeUndefined()
    expect(existsSync(join(f.candidate, 'started'))).toBe(false)
  })

  it('Profile 空闲检查失败时不启动候选，也不自动停止 Profile', async () => {
    const f = fixture()
    const b = bundleFixture(f, null)
    launch(f.context, b.options)
    await until(() => existsSync(join(f.launcher, 'started')))
    b.state.journal = { schema: 1, id: f.job.id, phase: 'prepared', oldExists: true, target: {} }
    b.state.failIdle = true
    f.store.writeJob(f.job)
    writeFileSync(join(f.launcher, 'request'), f.job.id)
    await until(() => f.store.readJob()?.phase === 'failed')
    expect(b.state.calls).toEqual(['idle', 'idle'])
    expect(existsSync(join(f.candidate, 'started'))).toBe(false)
    expect(readFileSync(join(f.launcher, 'started'), 'utf8').trim().split('\n')).toHaveLength(1)
  })

  it('commit 删除 journal 后的清理告警不回滚已生效版本', async () => {
    const f = fixture()
    const b = bundleFixture(f)
    b.state.warnAfterCommit = true
    selectCandidate(f)
    f.store.writeJob(f.job)
    launch(f.context, b.options)
    await until(() => f.store.readJob()?.phase === 'done')
    expect(b.state.calls).toEqual(['idle', 'activate', 'check', 'idle', 'commit', 'check'])
    expect(f.store.readJob()?.error).toContain('目录同步告警')
    expect(b.state.journal).toBeNull()
    expect(f.store.readActive()?.packageRoot).toBe(f.candidate)
    expect(existsSync(join(f.launcher, 'started'))).toBe(false)
  })
})
