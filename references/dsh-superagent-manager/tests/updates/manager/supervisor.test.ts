import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readManagerContext } from '../../../src/server/services/updates/manager/context.js'
import {
  createManagerStore,
  type InternalManagerJob,
} from '../../../src/server/services/updates/manager/store.js'
import * as managerStores from '../../../src/server/services/updates/manager/store.js'
import { runManagerSupervisor } from '../../../src/server/services/updates/manager/supervisor.js'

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
appendFileSync(join(root,'started'), JSON.stringify({pid:process.pid,version:pkg.version,root:process.env.DSH_SA_BASE,port:process.env.PORT,host:process.env.HOST,store:process.env.DSH_SAM_MANAGER_STORE,launcher:process.env.DSH_SAM_LAUNCH_PACKAGE,distro:process.env.DSH_SAM_WSL_DISTRO,user:process.env.DSH_SAM_WSL_USER,token:process.env.PM_TOKEN})+'\\n');
process.on('message', m => {if(m?.type==='manager-stop') process.exit(0)});
process.on('disconnect',()=>process.exit(0));
if (existsSync(join(root,'fail'))) process.exit(12);
if (!existsSync(join(root,'no-ready'))) process.send({type:'manager-ready',bootId:process.env.DSH_SAM_BOOT_ID,version:pkg.version});
let requested = '';
setInterval(()=>{const path=join(root,'request');if(existsSync(path)){const id=readFileSync(path,'utf8');if(id!==requested){requested=id;process.send({type:'manager-update-restart',id})}}},20);
`

function packageFixture(root: string, version: string) {
  mkdirSync(join(root, 'dist', 'server'), { recursive: true })
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'dsh-superagent-manager', version, managerUpdateProtocol: 1 }),
  )
  writeFileSync(join(root, 'dist', 'server', 'index.mjs'), childSource)
}

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'manager-supervisor-'))
  fixtures.push(base)
  const launcher = join(base, "original install's folder")
  const storeDir = join(base, 'control')
  packageFixture(launcher, '0.3.0')
  const context = readManagerContext({
    packageRoot: launcher,
    launcherRoot: launcher,
    storeDir,
    runtimeRoot: '/isolated/custom runtime',
    port: 38123,
    host: '0.0.0.0',
    wslDistro: 'test-distro',
  })
  const store = createManagerStore(storeDir)
  const candidate = join(storeDir, 'releases', randomUUID(), 'package')
  packageFixture(candidate, '0.4.0')
  const job: InternalManagerJob = {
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

function launch(context: ReturnType<typeof readManagerContext>) {
  const controller = new AbortController()
  const promise = runManagerSupervisor(context, {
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

describe('原生子进程中的 Manager Release 切换', () => {
  it('新版本 ready 后才提交 active，保留启动环境并停止旧进程', async () => {
    const f = fixture()
    vi.stubEnv('DSH_SAM_WSL_USER', 'fixture-user')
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
    const context = readManagerContext({ ...f.context, launcherVersion: '0.5.0' })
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
    const context = readManagerContext({ ...f.context, launcherVersion: '0.5.0' })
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
    const originalCreate = managerStores.createManagerStore
    vi.spyOn(managerStores, 'createManagerStore').mockImplementationOnce((directory) => {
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
