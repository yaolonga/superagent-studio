import { posix } from 'node:path'
import { describe, expect, it } from 'vitest'
import { layout } from '../src/server/infra/config.js'
import { cliCatalog } from '../src/server/services/local-agents/adapters/catalog.js'
import { CODEBUDDY_ENV_HOME } from '../src/server/services/local-agents/adapters/codebuddy/adapter.js'
import { createLocalAgentStrategies } from '../src/server/services/local-agents/adapters/index.js'
import { createAgentRuntimeRegistry } from '../src/server/services/local-agents/registry.js'
import type { LocalAgentRuntimeDeps } from '../src/server/services/local-agents/types.js'
import type { ProviderConfig } from '../src/shared/types.js'

function harness() {
  const paths = layout('/runtime')
  const files = new Map<string, string>()
  const dirs = new Set<string>()
  const permissions = new Map<string, number | undefined>()
  const acpHomes: string[] = []
  let acpReply: { authenticated: boolean | null; models: string[] } = { authenticated: null, models: [] }
  const providers: ProviderConfig[] = [
    { name: 'relay', displayName: 'Relay', baseURL: 'https://example.test/v1', apiKeyEnv: 'RELAY_KEY',
      api: 'openai-completions', models: ['model-a', 'model-b'] },
    { name: 'responses', displayName: 'Responses', baseURL: 'https://example.test/openai/v1', apiKeyEnv: 'RESP_KEY',
      api: 'openai-responses', models: ['model-r'] },
    { name: 'anthropic', displayName: 'Anthropic', baseURL: 'https://example.test', apiKeyEnv: 'ANT_KEY',
      api: 'anthropic-messages', models: ['model-c'] },
  ]
  const secrets: Record<string, string> = { RELAY_KEY: 'sk-example-secret', RESP_KEY: 'sk-responses-secret' }
  const deps: LocalAgentRuntimeDeps = {
    paths, runtimeHome: '/home/tester', usesWsl: true,
    proxyEnv: () => ({}),
    exists: (path) => files.has(path) || dirs.has(path),
    readJson: (path) => { try { return JSON.parse(files.get(path) || '') } catch { return undefined } },
    readText: (path) => { const text = files.get(path); if (text === undefined) throw new Error('missing'); return text },
    writeText: (path, text, mode) => { files.set(path, text); permissions.set(path, mode) },
    writeTextAtomic: (path, text, mode) => { files.set(path, text); permissions.set(path, mode) },
    chmod: (path, mode) => { permissions.set(path, mode) },
    mkdir: (path) => { dirs.add(path) },
    moveDir: async () => { throw new Error('unexpected move') },
    removeTree: async (path) => { for (const key of [...files.keys()]) if (key.startsWith(`${path}/`)) files.delete(key) },
    listDirNames: (path) => [...dirs].filter((dir) => posix.dirname(dir) === path).map((dir) => posix.basename(dir)),
    listProviders: () => providers,
    readProviderSecret: (name) => secrets[name] || null,
    run: async (cmd, args, _timeout, extraEnv) => {
      if (cmd === 'python3') {
        return { ok: true, code: 0, stdout: JSON.stringify(Object.fromEntries(cliCatalog.map((entry) => [entry.id,
          entry.id === 'codebuddy' ? { system: '/usr/bin/codebuddy' } : {}]))), stderr: '' }
      }
      if (args[0] === '-e') {
        acpHomes.push(extraEnv?.CODEBUDDY_CONFIG_DIR ?? '')
        return { ok: true, code: 0, stdout: `${JSON.stringify(acpReply)}\n`, stderr: '' }
      }
      return { ok: false, code: 127, stdout: '', stderr: 'unexpected command' }
    },
  }
  const adapter = createLocalAgentStrategies(deps).find((item) => item.id === 'codebuddy')!
  const registry = createAgentRuntimeRegistry(deps, [adapter])
  const home = posix.join(paths.agentsDir, 'codebuddy', 'home')
  const json = (name: string) => JSON.parse(files.get(posix.join(home, name))!)
  return {
    adapter, registry, deps, files, providers, secrets, home, json, permissions, acpHomes,
    setAcpReply: (reply: typeof acpReply) => { acpReply = reply },
  }
}

describe('CodeBuddy configuration adapter', () => {
  it('injects the managed runtime without opening an ACP session at project startup', async () => {
    const h = harness()
    await h.registry.configure('codebuddy', { modelSource: 'provider', providerName: 'relay' })
    h.acpHomes.length = 0
    expect(await h.registry.resolveProfileEnv()).toEqual({
      DSH_SUPERAGENT_CODEBUDDY_BIN: '/usr/bin/codebuddy', [CODEBUDDY_ENV_HOME]: h.home,
    })
    expect(h.acpHomes).toEqual([])
    await h.registry.get('codebuddy')
    expect(h.acpHomes).toEqual([h.home])
  })

  it('lists and saves execution defaults separately from CodeBuddy authentication and native settings', async () => {
    const h = harness()
    const native = '/home/tester/.codebuddy/settings.json'
    h.files.set(native, '{"model":"personal"}')
    expect((await h.registry.list()).agents[0]).toMatchObject({ id: 'codebuddy', supportsExecutionDefaults: true })

    const { snapshot } = h.registry.executionDefaults('codebuddy')
    expect(snapshot.values).toEqual({})
    const saved = h.registry.saveExecutionDefaults('codebuddy', snapshot.revision, { model: 'fixture/model', permissionMode: 'dontAsk' })
    expect(h.registry.listExecutionDefaults()[0]?.snapshot).toMatchObject({
      agentId: 'codebuddy', schemaVersion: 1, values: { model: 'fixture/model', permissionMode: 'dontAsk' },
    })
    expect(() => h.registry.saveExecutionDefaults('codebuddy', saved.revision, { permissionMode: 'always-allow' })).toThrow('权限模式')
    expect(h.files.get(native)).toBe('{"model":"personal"}')
    expect(h.files.has(h.deps.paths.configFile)).toBe(false)
  })

  it('logs CodeBuddy into the same Manager managed home as Provider models without overwriting model credentials', async () => {
    const h = harness()
    await h.registry.configure('codebuddy', { modelSource: 'provider', providerName: 'relay' })
    const providerModels = h.files.get(posix.join(h.home, 'models.json'))
    const session = await h.registry.authenticationSession('codebuddy')
    const runtime = await h.registry.modelTestRuntime('codebuddy')

    expect(session).toMatchObject({
      command: '/usr/bin/codebuddy',
      args: [],
      env: { CODEBUDDY_CONFIG_DIR: h.home },
    })
    expect(runtime).toMatchObject({
      binary: '/usr/bin/codebuddy',
      env: { [CODEBUDDY_ENV_HOME]: h.home },
    })
    expect(session.instructions).toContain('/login')
    expect(h.files.get(posix.join(h.home, 'models.json'))).toBe(providerModels)
  })

  it('combines native account models with custom models and detects native CLI login', async () => {
    const h = harness()
    const nativeHome = '/home/tester/.codebuddy'
    h.files.set(posix.join(nativeHome, 'settings.json'), JSON.stringify({ model: 'selected-custom-model' }))
    h.files.set(posix.join(nativeHome, 'models.json'), JSON.stringify({
      availableModels: ['available-custom-model'],
      models: [{ id: 'defined-custom-model', apiKey: 'must-not-leak' }],
    }))
    h.setAcpReply({ authenticated: true, models: ['account-model-a', 'account-model-b'] })

    const outcome = await h.adapter.probe()

    expect(outcome.auth).toMatchObject({ status: 'logged_in', method: 'CodeBuddy CLI 账号登录', configHome: nativeHome })
    expect(outcome.modelConfig).toMatchObject({ configHome: nativeHome, managedConfigDir: null })
    expect(outcome.modelConfig.catalogModels).toEqual(expect.arrayContaining([
      'account-model-a', 'account-model-b', 'available-custom-model', 'defined-custom-model', 'selected-custom-model',
    ]))
    expect(h.acpHomes.at(-1)).toBe(nativeHome)
    expect(JSON.stringify(outcome.modelConfig.catalogModels)).not.toContain('must-not-leak')
  })

  it('combines account models with managed Provider models and distinguishes a logged-out CLI', async () => {
    const h = harness()
    await h.registry.configure('codebuddy', { modelSource: 'provider', providerName: 'relay' })
    h.setAcpReply({ authenticated: false, models: ['account-model'] })

    const outcome = await h.adapter.probe()

    expect(outcome.auth).toMatchObject({ status: 'logged_out', configHome: h.home })
    expect(outcome.modelConfig).toMatchObject({ providerReady: true, managedConfigDir: h.home })
    expect(outcome.modelConfig.catalogModels).toEqual(expect.arrayContaining(['account-model', 'model-a', 'model-b']))
    expect(h.acpHomes.at(-1)).toBe(h.home)
  })

  it('previews and applies isolated Chat Completions configuration without exposing the secret', async () => {
    const h = harness()
    const input = { authMode: 'provider' as const, providerName: 'relay', model: 'model-b' }
    const preview = await h.registry.preview('codebuddy', input)
    expect(JSON.stringify(preview)).not.toContain('sk-example-secret')
    expect(preview.files.find((item) => item.filename === 'models.json')?.content).toContain('sk-e***ret')
    expect(h.files.size).toBe(0)

    const result = await h.registry.configure('codebuddy', input)
    expect(result.capabilities.supportedModelSources).toEqual(['cli', 'provider'])
    expect(result.capabilities.authentication).toMatchObject({ managerTerminal: true, withProviderModel: 'independent' })
    expect(result.auth.status).toBe('unknown')
    expect(result.modelConfig).toMatchObject({
      modelSource: 'provider', model: 'model-b', managedConfigDir: h.home, providerReady: true,
    })
    expect(h.json('settings.json')).toEqual({ model: 'model-b' })
    expect(h.json('models.json').models).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'model-b', url: 'https://example.test/v1/chat/completions', apiKey: 'sk-example-secret' }),
      expect.objectContaining({ id: 'model-a' }),
    ]))
    expect(h.permissions.get(posix.join(h.home, 'models.json'))).toBe(0o600)
    expect(h.permissions.get(h.home)).toBe(0o700)
    expect(await h.registry.resolveProfileEnv(null, { syncFile: false })).toMatchObject({
      DSH_SUPERAGENT_CODEBUDDY_BIN: '/usr/bin/codebuddy', [CODEBUDDY_ENV_HOME]: h.home,
    })
    expect(h.files.get(h.deps.paths.agentsEnvFile)).not.toContain('sk-example-secret')
  })

  it('uses Responses base URLs and keeps native configuration untouched across switches and restore', async () => {
    const h = harness()
    const native = '/home/tester/.codebuddy/settings.json'
    h.files.set(native, '{"model":"personal"}')
    await h.registry.configure('codebuddy', { authMode: 'provider', providerName: 'relay' })
    const changed = await h.registry.configure('codebuddy', { authMode: 'provider', providerName: 'responses' })
    expect(h.json('models.json').models[0]).toMatchObject({ api: 'openai-responses', url: 'https://example.test/openai/v1' })
    const backup = changed.backups?.find((item) => item.providerName === 'relay')
    expect(backup).toBeDefined()
    h.secrets.RELAY_KEY = 'new-relay-secret'
    await h.registry.restore('codebuddy', backup!.id)
    expect(h.json('models.json').models[0].apiKey).toBe('new-relay-secret')
    const login = await h.registry.configure('codebuddy', { authMode: 'login' })
    expect(login.modelConfig.modelSource).toBe('cli')
    expect(login.env[CODEBUDDY_ENV_HOME]).toBeNull()
    expect(h.files.get(native)).toBe('{"model":"personal"}')
    expect(h.files.get(h.deps.paths.agentsEnvFile)).not.toContain(`export ${CODEBUDDY_ENV_HOME}=`)
  })

  it('keeps probes read-only, synchronizes rotations, and clears stale credentials on provider deletion', async () => {
    const h = harness()
    await h.registry.configure('codebuddy', { authMode: 'provider', providerName: 'relay' })
    const before = h.files.get(posix.join(h.home, 'models.json'))
    h.secrets.RELAY_KEY = 'rotated-secret'
    expect((await h.adapter.probe()).modelConfig.compatibilityNote).toContain('不一致')
    expect(h.files.get(posix.join(h.home, 'models.json'))).toBe(before)
    expect(await h.registry.syncFromProviders()).toEqual({ changed: true })
    expect(h.json('models.json').models[0].apiKey).toBe('rotated-secret')
    h.providers.splice(0, 1)
    await h.registry.syncFromProviders()
    expect(h.json('models.json')).toEqual({ models: [] })
    expect((await h.adapter.probe()).auth.status).toBe('unknown')
  })

  it('preserves other CodeBuddy settings and model entries when syncing or removing the provider', async () => {
    const h = harness()
    h.files.set(posix.join(h.home, 'settings.json'), JSON.stringify({ theme: 'dark', apiKeyHelper: '/helper' }))
    h.files.set(posix.join(h.home, 'models.json'), JSON.stringify({
      availableModels: ['personal'], models: [{ id: 'personal', apiKey: 'personal-secret' }],
    }))
    const preview = await h.registry.preview('codebuddy', { authMode: 'provider', providerName: 'relay' })
    expect(JSON.stringify(preview)).not.toContain('personal-secret')
    await h.registry.configure('codebuddy', { authMode: 'provider', providerName: 'relay' })
    expect(h.json('settings.json')).toEqual({ theme: 'dark', apiKeyHelper: '/helper', model: 'model-a' })
    expect(h.json('models.json')).toMatchObject({ availableModels: ['personal', 'model-a', 'model-b'], models: [
      { id: 'personal', apiKey: 'personal-secret' }, expect.objectContaining({ id: 'model-a' }), expect.objectContaining({ id: 'model-b' }),
    ] })
    h.providers.shift()
    await h.registry.syncFromProviders()
    expect(h.json('settings.json')).toEqual({ theme: 'dark', apiKeyHelper: '/helper' })
    expect(h.json('models.json')).toEqual({ availableModels: ['personal'], models: [{ id: 'personal', apiKey: 'personal-secret' }] })
  })

  it('refuses to overwrite malformed configuration', async () => {
    const h = harness()
    const path = posix.join(h.home, 'settings.json')
    h.files.set(path, '{ broken')
    await expect(h.registry.configure('codebuddy', { authMode: 'provider', providerName: 'relay' })).rejects.toThrow('不是有效的 JSON')
    expect(h.files.get(path)).toBe('{ broken')
    expect(h.files.has(h.deps.paths.configFile)).toBe(false)
  })

  it('rejects a model ID owned by the user instead of overwriting it', async () => {
    const h = harness()
    const path = posix.join(h.home, 'models.json')
    const content = JSON.stringify({ models: [{ id: 'model-a', apiKey: 'personal-secret' }] })
    h.files.set(path, content)
    await expect(h.registry.configure('codebuddy', { authMode: 'provider', providerName: 'relay' })).rejects.toThrow('非托管的同名模型')
    expect(h.files.get(path)).toBe(content)
  })

  it('does not expose query values from provider URLs in previews', async () => {
    const h = harness()
    h.providers[0].baseURL = 'https://example.test/v1?access_token=private-value'
    const preview = await h.registry.preview('codebuddy', { authMode: 'provider', providerName: 'relay' })
    expect(JSON.stringify(preview)).not.toContain('private-value')
    await h.registry.configure('codebuddy', { authMode: 'provider', providerName: 'relay' })
    expect(h.json('models.json').models[0].url).toContain('private-value')
  })

  it('rejects unsupported providers and missing models before changing configuration', async () => {
    const h = harness()
    await expect(h.registry.configure('codebuddy', { authMode: 'provider', providerName: 'anthropic' })).rejects.toThrow('不兼容')
    h.providers[0].models = []
    await expect(h.registry.configure('codebuddy', { authMode: 'provider', providerName: 'relay' })).rejects.toThrow('默认模型')
    expect(h.files.size).toBe(0)
  })
})
