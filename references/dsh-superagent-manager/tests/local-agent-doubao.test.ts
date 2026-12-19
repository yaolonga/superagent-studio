import { describe, expect, it } from 'vitest'
import { layout } from '../src/server/infra/config.js'
import { cliCatalog } from '../src/server/services/local-agents/adapters/catalog.js'
import { createAgentRuntimeRegistry } from '../src/server/services/local-agents/registry.js'
import { createCliAgentAdapters } from '../src/server/services/local-agents/shared/cli-adapter.js'
import type { LocalAgentRuntimeDeps } from '../src/server/services/local-agents/types.js'
import icons from '../src/web/assets/agent-icons.generated.json'

const ok = (stdout = '') => ({ ok: true, code: 0, stdout, stderr: '' })

function makeDeps(inventory: Record<string, unknown>, onRun?: (cmd: string, args: string[]) => { ok: boolean; code: number; stdout: string; stderr: string } | undefined): LocalAgentRuntimeDeps {
  const files = new Map<string, string>()
  return {
    paths: layout('/runtime-root'),
    runtimeHome: '/home/manager',
    usesWsl: true,
    proxyEnv: () => ({}),
    exists: (path) => files.has(path),
    readJson: (path) => {
      const content = files.get(path)
      return content ? JSON.parse(content) : undefined
    },
    writeText: (path, content) => { files.set(path, content) },
    writeTextAtomic: (path, content) => { files.set(path, content) },
    chmod: () => {},
    mkdir: () => {},
    moveDir: async () => {},
    removeTree: async () => {},
    listDirNames: () => [],
    listProviders: () => [],
    run: async (cmd, args) => {
      if (cmd === 'python3' && args[1] === '-c') {
        return ok(JSON.stringify({ ...Object.fromEntries(cliCatalog.map((item) => [item.id, {}])), ...inventory }))
      }
      const custom = onRun?.(cmd, args)
      if (custom) return custom
      return { ok: false, code: 127, stdout: '', stderr: 'unexpected command' }
    },
  }
}

describe('Doubao CLI local agent adapter', () => {
  it('probes system binary via --version and --help (--acp), saves execution defaults, and opens QR login terminal', async () => {
    const deps = makeDeps({ doubao: { system: '/usr/local/bin/doubao' } }, (cmd, args) => {
      if (cmd === '/usr/local/bin/doubao' && args[0] === '--version') return ok('doubao 2.41.1\n')
      if (cmd === '/usr/local/bin/doubao' && args[0] === '--help') {
        return ok('ACP 客户端接入：\n  acp serve / --acp          通过标准输入输出提供 ACP v1 JSON-RPC 服务\n')
      }
      return undefined
    })

    const strategies = createCliAgentAdapters(deps, cliCatalog).filter((item) => item.id === 'doubao')
    expect(strategies).toHaveLength(1)
    const registry = createAgentRuntimeRegistry(deps, strategies)

    const outcome = await strategies[0]!.probe()
    expect(outcome).toMatchObject({
      id: 'doubao',
      name: 'Doubao CLI',
      npmPackage: '@bytedance/doubao-cli',
      available: true,
      source: 'system',
      binPath: '/usr/local/bin/doubao',
      version: 'doubao 2.41.1',
      env: { DSH_SUPERAGENT_DOUBAO_BIN: '/usr/local/bin/doubao' },
    })
    expect(outcome.capabilities.authentication).toMatchObject({
      managerTerminal: true,
      withProviderModel: 'unknown',
    })

    const defaults = registry.executionDefaults('doubao')
    expect(defaults.schema).toMatchObject({
      agentId: 'doubao',
      schemaVersion: 1,
    })
    expect(defaults.schema.fields.map((field) => field.key)).toEqual(['model', 'effort', 'permissionMode'])

    const saved = registry.saveExecutionDefaults('doubao', defaults.snapshot.revision, {
      model: 'doubao-seed-code',
      effort: 'high',
      permissionMode: 'bypass_permissions',
    })
    expect(saved.values).toEqual({
      effort: 'high',
      model: 'doubao-seed-code',
      permissionMode: 'bypass_permissions',
    })

    const session = await registry.authenticationSession('doubao')
    expect(session).toMatchObject({
      command: '/usr/local/bin/doubao',
      args: ['login'],
      cwd: '/home/manager',
      env: { DOUBAO_CLI_NO_UPDATE_CHECK: '1' },
    })
    expect(session.instructions).toContain('二维码')
  })

  it('includes synced Doubao icon and display name in Manager web assets', () => {
    expect((icons as Record<string, { name: string; svg: string }>).doubao).toMatchObject({
      name: 'Doubao CLI',
    })
    expect((icons as Record<string, { name: string; svg: string }>).doubao?.svg).toContain('<svg')
  })
})
