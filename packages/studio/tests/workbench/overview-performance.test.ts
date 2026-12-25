import { afterEach, expect, it, vi } from 'vitest'
import { invalidatePanelToken, panelTokens } from '@server/infra/dsh-client'
import { overview } from '@server/services/profile'

// 真实汇总、面板发现与健康投影；用内存替代运行目录和网络，不启动 WSL 和 Profile。
const runtime = vi.hoisted(() => ({
  names: [] as string[], logs: new Map<string, Buffer>(), stamp: 0, listening: false,
  tokens: '', tokenStamp: 0, reads: 0, lists: 0, writes: 0, probes: 0, active: 0, peak: 0,
}))

vi.mock('@server/infra/exec', () => ({
  PATHS: { root: '/fixture', state: '/fixture/state', node: '/fixture/node', bin: '/fixture/bin',
    dshHome: '/fixture/dsh', panelTokensFile: '/fixture/tokens.json' },
  PROJECTS: '/fixture/projects', PROFILES: '/fixture/profiles', LOGS: '/fixture/logs',
  MODELS: '/fixture/models', RUNTIME: '/fixture', PORT: 3090,
  getPanelProxyEnabled: () => false, isPortListening: () => runtime.listening,
}))
vi.mock('@server/infra/runtime', () => ({
  IS_WIN_HOST: false, USES_WSL: false, WSL_INFO: {}, toHostPath: (path: string) => path,
  rtExists: (path: string) => path === '/fixture/tokens.json' ? !!runtime.tokens : path !== '/fixture/models',
  rtListDir(path: string) {
    if (path === '/fixture/profiles') return runtime.names.map(name => ({ name, isDirectory: () => true }))
    if (path !== '/fixture/logs') throw new Error('Unexpected directory')
    runtime.lists++
    return [...runtime.logs.keys()].map(name => ({ name, isFile: () => true }))
  },
  rtStat(path: string) {
    if (path === '/fixture/logs') return { mtimeMs: runtime.stamp }
    if (path === '/fixture/tokens.json') return { mtimeMs: runtime.tokenStamp }
    if (path.endsWith('/removed.log')) throw new Error('rotated before stat')
    return { mtimeMs: Number(path.match(/(\d+)\.log$/)?.[1]) }
  },
  rtReadJson: (path: string) => path === '/fixture/tokens.json' ? JSON.parse(runtime.tokens) : {},
  rtReadText(path: string) {
    const project = path.match(/project-(\d+)\/machine\.patch\.yml$/)?.[1]
    if (project) return 'port: ' + (4100 + Number(project))
    if (path.endsWith('/99.log')) throw new Error('rotated before read')
    runtime.reads++
    return runtime.logs.get(path.split('/').at(-1)!)!.toString('utf8')
  },
  rtWriteTextAtomic(path: string, value: string) {
    if (path !== '/fixture/tokens.json') throw new Error('Unexpected write')
    runtime.writes++
    runtime.tokenStamp++
    runtime.tokens = value
  },
}))
vi.mock('@server/services/local-agents/index', () => ({}))
vi.mock('@server/services/identity', () => ({}))
vi.mock('@server/services/catalog', () => ({}))
vi.mock('@server/services/profile/environment', () => ({
  getProfileSharedEnvState: vi.fn(), saveProfileSharedEnv: vi.fn(), saveProfileSkillsConfig: vi.fn(), saveProfileMcpsConfig: vi.fn(),
}))
vi.mock('@server/services/templates', () => ({}))
vi.mock('@server/services/workflow-apply', () => ({}))
vi.mock('@server/services/skills/bindings', () => ({}))
vi.mock('@server/services/skills/catalog', () => ({}))
vi.mock('@server/services/mcps/bindings', () => ({}))
vi.mock('@server/services/mcps/definitions', () => ({}))
vi.mock('@server/services/profile/lifecycle/runtime', () => ({ profileWatchdogView: () => ({}) }))
vi.mock('@server/services/profile/create-job-store', () => ({ loadPersistedCreateJobs: () => [] }))
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

function seed(size: number) {
  runtime.stamp++
  runtime.listening = false
  runtime.tokens = ''
  runtime.logs.clear()
  runtime.names = Array.from({ length: size }, (_, i) => 'project-' + String(i).padStart(2, '0'))
  for (let i = 0; i < size; i++) {
    const banner = `http://127.0.0.1:${4100 + i}/?token=fixture_${i}`
    runtime.logs.set(i + '.log', Buffer.from(banner.padEnd(128 * 1024, '.')))
  }
  vi.stubGlobal('fetch', async (url: string) => {
    runtime.probes++
    runtime.peak = Math.max(runtime.peak, ++runtime.active)
    await Promise.resolve()
    runtime.active--
    const port = Number(new URL(url).port)
    return { headers: {}, ok: true, json: async () => ({ health: { runtime: { state: 'ready' } }, masterId: String(port) }) }
  })
}

async function sample() {
  runtime.reads = runtime.lists = runtime.writes = runtime.probes = runtime.peak = 0
  const cpu = process.cpuUsage()
  const start = performance.now()
  const { profiles } = await overview()
  const elapsed = performance.now() - start
  const { user, system } = process.cpuUsage(cpu)
  const rss = process.memoryUsage.rss()
  expect(profiles.map(p => p.name)).toEqual(runtime.names)
  expect(profiles.map(p => p.health.master)).toEqual(runtime.names.map((_, i) => String(4100 + i)))
  expect(profiles.map(p => p.panelUrl)).toEqual(runtime.names.map((name, i) => `/panel/${name}/?token=fixture_${i}`))
  return { elapsedMs: elapsed, cpuMs: (user + system) / 1000, rssMiB: rss / 2 ** 20,
    lists: runtime.lists, reads: runtime.reads, writes: runtime.writes, requests: runtime.probes, peak: runtime.peak }
}

const benchmark = process.env.STUDIO_OVERVIEW_BENCH === '1'
it.each([1, 5, 20])('跨项目总览：%i 个项目', async size => {
  const cold: Awaited<ReturnType<typeof sample>>[] = [], warm: typeof cold = []
  for (let i = 0; i < (benchmark ? 9 : 1); i++) {
    seed(size)
    cold.push(await sample())
    const next = await sample()
    expect(next).toMatchObject({ lists: 1, reads: 0, writes: 0 })
    warm.push(await sample())
  }
  expect(cold[0]).toMatchObject({ lists: 1, reads: size, writes: 1, requests: 2 * size, peak: size })
  expect(warm[0]).toMatchObject({ lists: 1, reads: 0, writes: 0, requests: 2 * size, peak: size })
  if (benchmark) {
    const median = (list: typeof cold) => Object.fromEntries(Object.keys(list[0]).map(key => {
      const values = list.map(item => item[key as keyof typeof item]).sort((a, b) => a - b)
      return [key, Number(values[Math.floor(values.length / 2)].toFixed(3))]
    }))
    console.log(JSON.stringify({ size, cold: median(cold), warm: median(warm) }))
  }
})

it('多端口共用日志时选择最新一份的最后记录，保留其它端口的持久化记录，不返回未请求端口', async () => {
  seed(3)
  runtime.logs.delete('2.log')
  runtime.logs.set('4.log', Buffer.from([
    'http://127.0.0.1:4101/?token=earlier', 'http://127.0.0.1:4101/?token=latest',
    'http://127.0.0.1:9411/?token=unrequested',
  ].join('\n')))
  runtime.tokens = JSON.stringify({ 4102: { token: 'offline' }, 9410: { token: 'unrelated' } })
  const { profiles } = await overview()
  expect(profiles.map(p => p.panelUrl?.split('?token=').at(-1))).toEqual(['fixture_0', 'latest', 'offline'])
  const saved = JSON.parse(runtime.tokens)
  expect(saved[9410]).toEqual({ token: 'unrelated' })
  expect(saved[9411]).toBeUndefined()
  expect([...panelTokens([4101, 4101, undefined]).keys()]).toEqual([4101])

  // 仅对应端口的重启使同名日志内的追加记录可见。
  runtime.logs.set('4.log', Buffer.from('http://127.0.0.1:4101/?token=renewed'))
  invalidatePanelToken(4101)
  runtime.reads = 0
  const refreshed = await overview()
  expect(refreshed.profiles[1].panelUrl).toContain('?token=renewed')
  expect(runtime.reads).toBe(1)
})

it('启动记录缺失的端口不触发重复目录扫描；单个面板离线或授权失败只影响本项目，后续刷新使用新状态', async () => {
  seed(4)
  runtime.logs.delete('3.log')
  runtime.lists = 0
  const normal = fetch
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes(':4100/')) throw new Error('offline')
    if (url.includes(':4101/orchestrator')) return { ok: false, status: 401 }
    return normal(url)
  })
  const first = await overview()
  expect(first.profiles.map(p => p.health.state)).toEqual(['down', 'http 401', 'ready', 'stopped'])
  expect(first.profiles[3].panelUrl).toBeNull()
  expect(runtime.lists).toBe(1)

  vi.stubGlobal('fetch', normal)
  runtime.logs.set('3.log', Buffer.from('http://127.0.0.1:4103/?token=started'))
  runtime.stamp++
  const second = await overview()
  expect(second.profiles.map(p => p.health.state)).toEqual(['ready', 'ready', 'ready', 'ready'])
  expect(second.profiles[3].panelUrl).toContain('?token=started')
})

it('已监听但未写入启动记录、旧凭据已失效：同一日志追加后下轮一起重查，无须目录变化', async () => {
  seed(3)
  runtime.listening = true
  runtime.logs.clear()
  runtime.logs.set('1.log', Buffer.from('http://127.0.0.1:4100/?token=old'))
  runtime.reads = runtime.lists = 0
  const normal = fetch
  const refuse = vi.fn(async (url: string) => url.includes('orchestrator') ? { ok: false, status: 403 } : normal(url))
  vi.stubGlobal('fetch', refuse)
  const denied = await overview()
  expect(denied.profiles.map(p => p.health.state)).toEqual(['http 403', 'running', 'running'])
  expect(runtime).toMatchObject({ reads: 1, lists: 1 })
  expect(refuse).toHaveBeenCalledTimes(2)
  vi.stubGlobal('fetch', normal)
  runtime.logs.set('1.log', Buffer.from(runtime.names.map((_, i) => `http://127.0.0.1:${4100 + i}/?token=fixture_${i}`).join(' ')))
  expect(await sample()).toMatchObject({ reads: 1, lists: 1, requests: 6 })
})

it('未监听时只短暂缓存缺失记录，追加到同名日志后也能发现', () => {
  vi.useFakeTimers()
  seed(1)
  runtime.reads = 0
  runtime.logs.set('0.log', Buffer.from('starting'))
  expect(panelTokens([4100]).size).toBe(0)
  expect(panelTokens([4100]).size).toBe(0)
  expect(runtime.reads).toBe(1)
  runtime.logs.set('0.log', Buffer.from('http://127.0.0.1:4100/?token=started'))
  vi.advanceTimersByTime(5_000)
  expect(panelTokens([4100]).get(4100)?.token).toBe('started')
})

it('日志轮转不影响其他端口，持久化记录不可读时不覆盖原文件', async () => {
  seed(2)
  runtime.logs.set('removed.log', Buffer.alloc(0))
  runtime.logs.set('99.log', Buffer.alloc(0))
  runtime.tokens = '{truncated'
  expect(await sample()).toMatchObject({ lists: 1, reads: 2, writes: 0, requests: 4 })
  expect(runtime.tokens).toBe('{truncated')
})
