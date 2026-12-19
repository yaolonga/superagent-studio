import { posix } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { layout } from '../src/server/infra/config.js'
import { createCliAgentAdapters as createAdapters } from '../src/server/services/local-agents/shared/cli-adapter.js'
import { cliCatalog } from '../src/server/services/local-agents/adapters/catalog.js'
import { cliEnvKey } from '../src/server/services/local-agents/distributions/cli.js'
import { assertSafeManagedPath } from '../src/server/services/local-agents/distributions/discovery.js'
import { createAgentRuntimeRegistry } from '../src/server/services/local-agents/registry.js'
import type { LocalAgentRuntimeDeps } from '../src/server/services/local-agents/types.js'

const success = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' })
const createCliAgentAdapters = (deps: LocalAgentRuntimeDeps) => createAdapters(deps, cliCatalog)
const inventory: Record<string, Record<string, unknown>> = {}
const writes: Array<{ path: string; content: string }> = []
const calls: Array<{ cmd: string; args: string[] }> = []

function makeDeps(): LocalAgentRuntimeDeps {
  return {
    paths: layout('/runtime-root'),
    runtimeHome: '/home/tester',
    usesWsl: true,
    proxyEnv: () => ({}),
    exists: () => false,
    readJson: () => undefined,
    writeText: (path, content) => writes.push({ path, content }),
    writeTextAtomic: (path, content) => writes.push({ path, content }),
    chmod: () => {},
    mkdir: () => {},
    moveDir: async () => {},
    removeTree: async () => {},
    listDirNames: () => [],
    listProviders: () => [],
    run: async (cmd, args) => {
      calls.push({ cmd, args })
      if (cmd === 'python3' && args[1] === '-c') {
        return success(
          JSON.stringify({ ...Object.fromEntries(cliCatalog.map((entry) => [entry.id, {}])), ...inventory }),
        )
      }
      if (cmd === '/usr/bin/qodercli' && args[0] === '--version') return success('1.0.10\n')
      if (cmd === '/usr/bin/qodercli' && args[0] === '--help') return success('Usage: qodercli [options]\n')
      if (['/usr/bin/gemini', '/usr/bin/traecli'].includes(cmd) && args[0] === '--version') {
        return success('1.2.3\n')
      }
      if (cmd === 'curl') return { ok: false, code: 6, stdout: '', stderr: 'no network in test' }
      if (cmd === 'uname') return success('Linux x86_64')
      return { ok: false, code: 127, stdout: '', stderr: 'unexpected command' }
    },
  }
}

function setEntry(id: string, fields: Record<string, unknown>) {
  inventory[id] = fields
}

afterEach(() => {
  for (const id of Object.keys(inventory)) delete inventory[id]
  writes.length = 0
  calls.length = 0
})

describe('本机智能体目录适配器', () => {
  it.each([
    ['qwen', []], ['opencode', ['auth', 'login']], ['kimi', ['login']], ['copilot', ['login', '--device-code']], ['cursor', null],
  ] as const)('为 %s 独立注册执行默认值和已核实的登录入口', async (id, args) => {
    const deps = makeDeps()
    setEntry(id, { system: `/opt/${id}` })
    const strategies = createCliAgentAdapters(deps).filter(item => item.id === id)
    const registry = createAgentRuntimeRegistry(deps, strategies)
    const { snapshot, schema } = registry.executionDefaults(id)
    expect(schema).toMatchObject({ agentId: id, schemaVersion: 1, fields: [{ key: 'model' }] })
    expect(registry.saveExecutionDefaults(id, snapshot.revision, { model: 'account/test' })).toMatchObject({ values: { model: 'account/test' } })
    const agent = await strategies[0]!.probe()
    if (args) {
      expect(agent.capabilities.authentication?.managerTerminal).toBe(true)
      await expect(registry.authenticationSession(id)).resolves.toMatchObject({ command: `/opt/${id}`, args, cwd: deps.runtimeHome })
    } else {
      expect(agent.capabilities.authentication?.managerTerminal).toBeFalsy()
      await expect(registry.authenticationSession(id)).rejects.toThrow()
    }
  })
  it('新增策略同时参与扫描、版本探测、配置和环境导出', async () => {
    const deps = makeDeps()
    const run = deps.run
    deps.run = async (cmd, args) => {
      if (cmd === '/opt/demo') return success(args[0] === 'version' ? '2.1.0' : 'demo --worker')
      return run(cmd, args)
    }
    setEntry('demo', { system: '/opt/demo' })
    const strategies = createAdapters(deps, [{
      id: 'demo', name: 'Demo', command: 'demo', npm: '@example/demo',
      probe: { versionArgs: ['version'], help: { pattern: /--worker/, label: '执行入口' } },
      extend: (_, base) => ({ ...base, configAdapter: { executionDefaults: { version: 3, fields: [] } },
        profileWorkspace: { skillDirectory: '.demo/skills', mcp: 'workspace-json' },
        injectedEnvKeys: [...base.injectedEnvKeys, 'DEMO_CONFIG_HOME'],
        profileConfigHome: { profileKey: 'demoHome', envKey: 'DEMO_CONFIG_HOME' },
      }),
    }])
    const registry = createAgentRuntimeRegistry(deps, strategies)
    const { agents } = await registry.list()
    expect(agents).toMatchObject([{ id: 'demo', version: '2.1.0', supportsExecutionDefaults: true }])
    expect(JSON.parse(calls[0].args.at(-1)!)).toEqual([{ id: 'demo', command: 'demo', key: 'DSH_SUPERAGENT_DEMO_BIN' }])
    expect(registry.executionDefaults('demo').schema.schemaVersion).toBe(3)
    expect(registry.profileExecutors().find(({ id }) => id === 'demo')).toEqual({ id: 'demo', name: 'Demo',
      skillDirectory: '.demo/skills', mcp: 'workspace-json' })
    const profileConfig = registry.profileConfigHomes({ demoHome: ' /opt/demo-config ', unknownHome: '/ignored' })
    expect(profileConfig).toEqual({ demoHome: '/opt/demo-config' })
    expect(registry.profileEnvOverrides(profileConfig)).toEqual({ DEMO_CONFIG_HOME: '/opt/demo-config' })
    expect(registry.profileEnvOverrides({ demoHome: 'relative/path' })).toEqual({})
    expect(await registry.syncAgentsEnvFile(agents)).toEqual({ DSH_SUPERAGENT_DEMO_BIN: '/opt/demo' })
    expect(() => createAgentRuntimeRegistry(deps, [...strategies, ...strategies])).toThrow('重复注册')
  })

  it('通用适配器不宣称支持最新版本查询', () => {
    const adapters = createCliAgentAdapters(makeDeps())
    expect(adapters.every((adapter) => !adapter.capabilities.supportsUpdateCheck)).toBe(true)
  })

  it('对 Gemini 和 TRAE 使用插件相同的版本探针并展示实际版本', async () => {
    setEntry('gemini', { system: '/usr/bin/gemini' })
    setEntry('trae', { system: '/usr/bin/traecli' })
    const adapters = createCliAgentAdapters(makeDeps())
    for (const id of ['gemini', 'trae']) {
      const result = await adapters.find((item) => item.id === id)!.probe()
      expect(result).toMatchObject({ available: true, source: 'system', version: '1.2.3' })
    }
  })

  it('旧版 Qoder 不通过 ACP 探针，改用完整托管副本', async () => {
    setEntry('qoder', {
      system: '/usr/bin/qodercli',
      managed: '/runtime-root/toolchain/agents/qoder/cli/bin/qodercli',
      version: '2.0.0',
    })
    const adapter = createCliAgentAdapters(makeDeps()).find((item) => item.id === 'qoder')!
    const result = await adapter.probe()
    expect(result).toMatchObject({
      available: true,
      source: 'managed',
      binPath: '/runtime-root/toolchain/agents/qoder/cli/bin/qodercli',
    })
    expect(result.systemCandidatesChecked).toContainEqual(
      expect.objectContaining({ path: '/usr/bin/qodercli', usable: false }),
    )
    expect(calls.filter((call) => call.cmd === '/usr/bin/qodercli').map((call) => call.args[0])).toEqual([
      '--version',
      '--help',
    ])
  })

  it('不兼容的系统 Qoder 仍显示可安装，并说明原因', async () => {
    setEntry('qoder', { system: '/usr/bin/qodercli' })
    const adapter = createCliAgentAdapters(makeDeps()).find((item) => item.id === 'qoder')!
    const result = await adapter.probe()
    expect(result).toMatchObject({
      available: false,
      source: 'none',
      compatibilityWarning: '系统版 Qoder CLI 未通过插件 ACP 入口检查',
    })
  })

  it('系统 pi/amp 使用非标准目录时导出配套程序 PATH', async () => {
    for (const id of ['pi', 'amp']) {
      const entry = cliCatalog.find((item) => item.id === id)!
      setEntry(id, {
        system: `/home/tester/.local/bin/${entry.command}`,
        companionPath: `/home/tester/.local/bin/${entry.companion!.command}`,
      })
    }
    const deps = makeDeps()
    const registry = createAgentRuntimeRegistry(deps, createCliAgentAdapters(deps))
    const result = await registry.list()
    expect(result.agents.find((agent) => agent.id === 'pi')?.runtimePathDirs).toEqual([
      '/home/tester/.local/bin',
    ])
    expect(result.agents.find((agent) => agent.id === 'amp')?.runtimePathDirs).toEqual([
      '/home/tester/.local/bin',
    ])
    await registry.syncAgentsEnvFile(result.agents)
    expect(writes.at(-1)?.content).toContain('/home/tester/.local/bin')
  })

  it('缺少系统配套程序时优先使用托管版本', async () => {
    setEntry('amp', {
      system: '/home/tester/.local/bin/amp-acp',
      missingCompanion: 'amp',
      managed: '/runtime-root/toolchain/agents/amp/cli/bin/amp-acp',
      version: '0.13.0',
    })
    const adapter = createCliAgentAdapters(makeDeps()).find((item) => item.id === 'amp')!
    await expect(adapter.probe()).resolves.toMatchObject({ available: true, source: 'managed' })
  })

  it('缺少系统配套程序时允许开始托管安装', async () => {
    setEntry('amp', { system: '/home/tester/.local/bin/amp-acp', missingCompanion: 'amp' })
    const adapter = createCliAgentAdapters(makeDeps()).find((item) => item.id === 'amp')!
    await expect(adapter.install()).rejects.toThrow('内置 Node/npm 运行时尚未初始化')
    expect(calls.some((call) => call.cmd === 'python3' && call.args[1] === '-c')).toBe(true)
  })

  it('托管修改拒绝逃出目录边界的目标', async () => {
    const deps = makeDeps()
    deps.run = async (cmd, args) => {
      if (cmd !== 'python3') throw new Error(`unexpected command ${cmd}`)
      const { spawnSync } = await import('node:child_process')
      const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', args, {
        encoding: 'utf8',
      })
      return {
        ok: result.status === 0,
        code: result.status ?? -1,
        stdout: result.stdout,
        stderr: result.stderr,
      }
    }
    await expect(
      assertSafeManagedPath(deps, posix.join(deps.paths.agentsDir, '..', 'outside')),
    ).rejects.toThrow('拒绝修改')
    await expect(
      assertSafeManagedPath(deps, posix.join(deps.paths.agentsDir, 'gemini', 'cli')),
    ).resolves.toBeUndefined()
  })

  it('为每个目录项生成互不冲突的执行环境键', () => {
    const keys = cliCatalog.map((entry) => cliEnvKey(entry.id))
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys).toContain('DSH_SUPERAGENT_DEEPAGENTS_BIN')
  })
})
