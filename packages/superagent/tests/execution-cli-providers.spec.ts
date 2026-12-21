import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { DefaultAgentRegistry } from '@superagent-studio/agent-host/agent-registry'
import { DefaultTargetResolver } from '../src/execution/application/target-resolver.ts'
import type { JsonValue } from '@superagent-studio/contracts/hosted'
import { ACP_CLI_PROVIDERS, type AcpCliProvider } from '@superagent-studio/agent-host/providers/acp/catalog'
import * as acp from '@superagent-studio/agent-host/providers/acp/discovery'
import { registerAcpProvider } from '@superagent-studio/agent-host/providers/acp/provider'
import * as codex from '@superagent-studio/agent-host/providers/codex/discovery'
import * as claude from '@superagent-studio/agent-host/providers/claude/discovery'
import { createBuiltinLocalProviderCatalog, LocalProviderCatalog } from '@superagent-studio/agent-host/providers/registry'
import { ProviderRuntimeInventory } from '@superagent-studio/agent-host/providers/runtime-inventory'
import { createAgentConfigurationRegistry } from '@superagent-studio/contracts/agent-defaults'
import { cliIcons, cliTitle } from '@superagent-studio/agent-host/providers/shared/cli-presentation'
import { RuntimeStatusCache } from '@superagent-studio/agent-host/providers/shared/discovery'
import { createRemoteProviders } from '@superagent-studio/agent-host/remote/management/providers'
import { modelTestProviders } from '@superagent-studio/agent-host/remote/management/model-test'
import { workerBin } from '../src/infra/environment.ts'
import { SettingsSchema } from '../src/policy.ts'
import { hostedRouting } from './fixtures/execution-routing.ts'
import { startRuntime } from './fixtures/host.ts'
import { installedProviderRuntime, missingProviderRuntime } from './fixtures/provider-probe.ts'
import { setup } from './fixtures/review-gate.ts'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'dsh-cli 目录 ')) })
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function entry(name: string, dir = root) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, 'not a real binary')
  chmodSync(file, 0o755)
  return file
}

function registryForHost() {
  const catalog = createBuiltinLocalProviderCatalog(), registry = new DefaultAgentRegistry()
  for (const provider of catalog.list()) registry.register(provider.createAdapter({
    stateDir: root, toolsForTicket: () => [], environmentForTicket: () => ({}),
  }))
  return { catalog, registry }
}

const input = (providerId: string) => ({ settings: SettingsSchema.parse({ executor: { routing: hostedRouting(providerId) } }), ticket: setup().current(),
  promptRevision: '1', promptDigest: 'p', skillsDigest: 's' })

it('discovers installed CLI wrappers without launching an interactive program or traversing worker shims', async () => {
  const options = { platform: 'win32' as const, env: { PATH: `${workerBin(root)};${root}` }, execPath: join(root, 'node.exe') }
  const execProbe = vi.fn().mockResolvedValue({ stdout: '1.2.3\nignored' })
  const providers: AcpCliProvider[] = [
    { id: 'gemini', title: 'Gemini', binary: 'gemini', args: ['--acp'], versionArgs: ['--version'] },
    { id: 'wrapper', title: 'Wrapper', binary: 'wrapper', args: [], versionArgs: [] },
    { id: 'alias', title: 'Alias', binary: 'primary', aliases: ['secondary'], args: [] },
  ]
  entry('gemini.exe', workerBin(root))
  entry('gemini')
  const gemini = entry('gemini.cmd'), wrapper = entry('wrapper.exe'), alias = entry('secondary.cmd')
  const result = await Promise.all(providers.map(provider => acp.discoverAcpRuntime(provider, { ...options, stateDir: root, execProbe })))
  expect(result).toMatchObject([{ state: 'available', binaryVersion: '1.2.3', binaryPath: gemini },
    { state: 'available', binaryPath: wrapper }, { state: 'available', binaryPath: alias }])
  expect(execProbe).toHaveBeenCalledExactlyOnceWith(gemini, ['--version'], undefined)
  expect(acp.resolveAcpBinary(providers[0]!, root, { ...options, env: { PATH: root, DSH_SUPERAGENT_GEMINI_BIN: 'relative.cmd' } })).toBeUndefined()
  const cli = entry('cli-acp')
  expect(acp.resolveAcpBinary(providers[0]!, root, { platform: 'linux', env: { DSH_SUPERAGENT_GEMINI_BIN: cli } })).toBe(cli)
})

it('avoids the desktop launcher, rejects negative probes and does not relay errors from version commands', async () => {
  const agy = ACP_CLI_PROVIDERS.find(item => item.id === 'antigravity')!
  const desktop = entry('antigravity.cmd'), binary = entry('agy.exe')
  const env = { PATH: root }, platform = 'win32' as const
  expect(acp.resolveAcpBinary(agy, root, { platform, env })).toBeUndefined()
  expect(acp.resolveAcpBinary(agy, root, { platform, env: { ...env, DSH_SUPERAGENT_ANTIGRAVITY_BIN: binary } })).toBe(binary)
  const gemini = entry('gemini.cmd')
  const execProbe = vi.fn().mockRejectedValue(new Error('unexpected private log'))
  const failed = await acp.discoverAcpRuntime(ACP_CLI_PROVIDERS.find(item => item.id === 'gemini')!,
    { stateDir: root, platform, env: { ...env, DSH_SUPERAGENT_GEMINI_BIN: gemini }, execProbe })
  expect(failed).toMatchObject({ state: 'misconfigured', binaryPath: gemini, detail: 'CLI version check failed' })
  expect(execProbe).toHaveBeenCalledExactlyOnceWith(gemini, ['--version'], undefined)
  expect(JSON.stringify(failed)).not.toContain('private log')
  expect(execProbe).not.toHaveBeenCalledWith(desktop, expect.anything(), expect.anything())
  expect(createBuiltinLocalProviderCatalog().resolveRuntime('gemini', 'local-gemini', input('gemini').settings.executor,
    { stateDir: root, cachedBinaryPath: () => null })).toBeUndefined()
})

it('reads Gemini version only from the npm package actually launched by the shim and falls back on any mismatch', async () => {
  const gemini = ACP_CLI_PROVIDERS.find(item => item.id === 'gemini')!
  const binary = entry('gemini.cmd')
  const dir = join(root, 'node_modules', '@google', 'gemini-cli')
  const target = entry('index.js', join(dir, 'dist'))
  const manifest = join(dir, 'package.json')
  const metadata = { name: '@google/gemini-cli', version: '0.33.1', bin: { gemini: 'dist/index.js' } }
  writeFileSync(manifest, JSON.stringify(metadata))
  const execProbe = vi.fn().mockResolvedValue({ stdout: '0.34.0' })
  const discover = () => acp.discoverAcpRuntime(gemini, { stateDir: root, platform: 'win32', env: { DSH_SUPERAGENT_GEMINI_BIN: binary }, execProbe })
  writeFileSync(binary, '@echo off\r\n"%_prog%" "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*\r\n')
  expect(await discover()).toMatchObject({ state: 'available', binaryVersion: '0.33.1', binaryPath: binary })
  expect(await acp.probeAcpBinary(gemini, target, undefined, execProbe, 'linux')).toBe('0.33.1')
  expect(execProbe).not.toHaveBeenCalled()
  for (const wrong of [{ name: 'different' }, { bin: { gemini: 'other.js' } }, { version: 'invalid' }]) {
    writeFileSync(manifest, JSON.stringify({ ...metadata, ...wrong }))
    expect(await discover()).toMatchObject({ state: 'available', binaryVersion: '0.34.0' })
  }
  writeFileSync(manifest, JSON.stringify(metadata))
  rmSync(target)
  expect(await discover()).toMatchObject({ state: 'available', binaryVersion: '0.34.0' })
  entry('index.js', join(dir, 'dist'))
  writeFileSync(binary, 'node "%dp0%\\other.js" %*')
  expect(await discover()).toMatchObject({ state: 'available', binaryVersion: '0.34.0' })
  expect(execProbe).toHaveBeenCalledTimes(5)
})

it('shares the same supported model testing and login capabilities across installations', () => {
  const catalog = createBuiltinLocalProviderCatalog()
  const tests = modelTestProviders(catalog)
  expect(tests.map(item => item.providerId)).toEqual(catalog.list().map(item => item.id))
  const editable = tests.filter(item => item.modelOverride).map(item => item.providerId).sort()
  expect(editable).toEqual(['claude-code', 'codebuddy', 'codex', 'copilot', 'cursor', 'doubao', 'gemini', 'kimi', 'opencode', 'qwen'])
  expect(catalog.list().filter(item => item.authenticationTerminal).map(item => item.id).sort()).toEqual(editable.filter(id => id !== 'cursor'))
  for (const id of editable) expect(catalog.get(id)?.configuration?.remoteDefaults?.some(field => field.key === 'model')).toBe(true)
})

it('shares matching probes, isolates different accounts and limits concurrent metadata sessions', async () => {
  const provider = ACP_CLI_PROVIDERS.find(item => item.id === 'opencode')!
  const binary = entry('opencode.cmd')
  let peak = 0, active = 0
  const blocked = Promise.withResolvers<void>()
  const metadataProbe = vi.fn(async (_cli, _binary, { env }) => {
    peak = Math.max(++active, peak)
    await blocked.promise
    active--
    return { defaultModel: env.ACCOUNT }
  })
  const read = (account: string, signal?: AbortSignal) => acp.discoverAcpRuntime(provider, {
    stateDir: root, platform: 'win32', env: { DSH_SUPERAGENT_OPENCODE_BIN: binary, ACCOUNT: account }, metadataProbe, signal,
  })
  const controller = new AbortController()
  const queries = [read('first'), read('first'), read('second'), read('third')]
  const cancelled = expect(read('fourth', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  try { await vi.waitFor(() => expect(metadataProbe).toHaveBeenCalledTimes(2)) }
  finally { controller.abort(); blocked.resolve() }
  await cancelled
  expect((await Promise.all(queries)).map(status => status.defaultModel)).toEqual(['first', 'first', 'second', 'third'])
  expect(peak).toBe(2)
  expect(metadataProbe).toHaveBeenCalledTimes(3)
})

it('keeps the CLI available when model inspection fails and returns models from the execution node when it succeeds', async () => {
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const gemini = ACP_CLI_PROVIDERS.find(item => item.id === 'gemini')!
  const binary = entry('gemini.cmd')
  const metadataProbe = vi.fn().mockRejectedValueOnce(new Error('private diagnostic'))
    .mockResolvedValueOnce({ defaultModel: 'node-default', models: [{ slug: 'node-supported' }] })
  const options = { stateDir: root, homeDir: root, platform: 'win32' as const, env: { DSH_SUPERAGENT_GEMINI_BIN: binary },
    execProbe: vi.fn().mockResolvedValue({ stdout: '0.33.1' }), metadataProbe }
  const unavailableModels = await acp.discoverAcpRuntime(gemini, options)
  expect(unavailableModels).toMatchObject({ state: 'available', binaryVersion: '0.33.1', configuration: { model: true } })
  expect(JSON.stringify(unavailableModels)).not.toContain('private diagnostic')
  expect(unavailableModels.models).toEqual(acp.readGeminiLocalFallback(options).metadata.models)
  expect(unavailableModels.defaultModel).toBeUndefined()
  await acp.discoverAcpRuntime(gemini, options)
  expect(metadataProbe).toHaveBeenCalledOnce()
  clock.mockReturnValue(now + 16_000)
  const discovered = await acp.discoverAcpRuntime(gemini, options)
  expect(discovered).toMatchObject({ defaultModel: 'node-default', models: [{ slug: 'node-supported' }] })
})

it('keeps a Qoder CLI without an advertised ACP flag out of the inventory and continues to the next installation', async () => {
  const qoder = ACP_CLI_PROVIDERS.find(item => item.id === 'qoder')!
  const desktop = entry('qoder.cmd'), old = entry('qodercli.exe'), bin = join(root, 'npm')
  const updated = entry('qodercli.cmd', bin)
  const execProbe = vi.fn(async (file: string, args: string[]) => ({ stdout: args[0] === '--version'
    ? file === old ? '1.0.10' : '1.1.111'
    : file === old ? 'Options: --acp-legacy' : 'Options:\n  --acp  Start ACP server' }))
  const options = { stateDir: root, platform: 'win32' as const, env: { PATH: root }, execProbe, execPath: join(root, 'node.exe') }
  const unavailable = await acp.discoverAcpRuntime(qoder, options)
  expect(unavailable).toMatchObject({ state: 'misconfigured', binaryVersion: '1.0.10', binaryPath: old, detail: expect.stringContaining('--acp') })
  const result = await acp.discoverAcpRuntime(qoder, { ...options, env: { PATH: `${root};${bin}` } })
  expect(result).toMatchObject({ state: 'available', binaryVersion: '1.1.111', binaryPath: updated })
  expect(execProbe.mock.calls.some(([file]) => file === desktop)).toBe(false)
})

it('waits for an inventory refresh before dispatch and discards a stale executable if the scan fails', async () => {
  const second = Promise.withResolvers<string[]>()
  const scan = vi.fn<() => Promise<string[]>>().mockResolvedValueOnce(['old']).mockReturnValueOnce(second.promise).mockResolvedValueOnce([])
  const cache = new RuntimeStatusCache(scan)
  await cache.get()
  const refresh = cache.get(true)
  const dispatch = cache.get()
  second.reject(new Error('scan failed'))
  await expect(refresh).rejects.toThrow('scan failed')
  await expect(dispatch).rejects.toThrow('scan failed')
  expect(cache.cached).toBeUndefined()
  expect(await cache.get()).toEqual([])
  expect(scan).toHaveBeenCalledTimes(3)
})

it('resolves every ACP catalog entry through local and remote inventories with the same provider, icon and capabilities', async () => {
  const { catalog, registry } = registryForHost()
  const resolver = new DefaultTargetResolver({ registry })
  const statuses = ACP_CLI_PROVIDERS.map(({ id, title }) => ({ id, title, available: true, binary: join(root, id), checkedAt: new Date().toISOString() }))
  vi.spyOn(acp, 'discoverAcpRuntime').mockImplementation(async ({ id }) => installedProviderRuntime(join(root, id)))
  vi.spyOn(codex, 'discoverCodexRuntime').mockResolvedValue({ state: 'missing', source: 'none', authentication: 'unknown', checkedAt: '' })
  vi.spyOn(claude, 'discoverClaudeRuntime').mockResolvedValue({ state: 'missing', source: 'none', authentication: 'unknown', checkedAt: '' })
  const remote = createRemoteProviders('node-1', root)
  const remoteList = await remote.probeRuntime()
  expect(new Set(remoteList.map(item => item.providerId)).size).toBe(statuses.length)
  expect(registry.list()).toHaveLength(statuses.length + 2)
  for (const { id, title, binary } of statuses) {
    const context = input(id)
    const plan = resolver.resolve(context)
    if (!plan.ok) throw new Error(plan.error.message)
    const local = catalog.resolveRuntime(id, plan.plan.target.runtimeId, context.settings.executor, { stateDir: root, cachedBinaryPath: () => binary })
    expect(local).toMatchObject({ providerId: id, connection: 'acp', configRevision: plan.plan.runtimeConfigRevision, installationRef: binary })
    expect(plan.plan.runtimeOptions).toEqual(id === 'gemini' ? { model: '', sandbox: 'cli-default', approvalMode: 'cli-default' } : {})
    expect(remote.registry.get(id, 'acp')?.describe()).toEqual(registry.get(id, 'acp')?.describe())
    expect(remoteList.find(row => row.providerId === id)?.probe.capabilities).toEqual(plan.plan.negotiated)
    expect(cliTitle(id)).toBe(title)
    expect(cliIcons.get(id)).toMatch(/^data:image\/svg\+xml,/)
  }
  expect(new Set(registry.list().map(provider => cliIcons.get(provider.id))).size).toBe(registry.list().length)
})

it('does not implicitly launch the first registered CLI when the profile uses built-in DSH', () => {
  const { registry } = registryForHost()
  const resolver = new DefaultTargetResolver({ registry })
  expect(resolver.resolve({ ...input('codex'), settings: SettingsSchema.parse({}) }))
    .toMatchObject({ ok: false, error: { retryable: false } })
})

it('accepts a new strategy in profile validation, local dispatch, panel declarations, and remote option validation', async () => {
  const id = 'fixture-agent'
  const binary = join(root, id)
  const fields = z.strictObject({ limit: z.number().int().min(0).optional(), verbose: z.boolean().optional() })
  const strategy = registerAcpProvider({
    id, title: 'Fixture Agent', binary: id, args: ['acp'], prepare: args => ({ args }),
    executionConfiguration: {
      providerId: id, settingsKey: 'fixtureAgent', snapshotVersion: 1, profileSchema: fields, snapshotValues: fields,
      defaults: { limit: 2, verbose: true }, editor: { rows: [[{ key: 'verbose', kind: 'boolean', label: 'Verbose' }]] },
    },
  })
  const options = createAgentConfigurationRegistry([strategy.configuration])
  const settings = input(id).settings
  const snapshot = { agentId: id, schemaVersion: 1, revision: 'f'.repeat(64), values: { limit: 0, verbose: true } }
  const executor = { ...settings.executor, ...z.strictObject(options.profileOptions).parse({ fixtureAgent: { verbose: false } }),
    managerAgentDefaults: options.snapshots.parse([snapshot]) }
  const catalog = new LocalProviderCatalog([strategy])
  const host = { stateDir: root, toolsForTicket: () => [], environmentForTicket: () => ({}) }
  const registry = new DefaultAgentRegistry()
  registry.register(strategy.createAdapter(host))
  const probe = vi.spyOn(acp, 'discoverAcpRuntime').mockResolvedValue(installedProviderRuntime(binary, '1.2.3'))
  const inventory = new ProviderRuntimeInventory(catalog, registry.list(), host)
  expect(inventory.registrations()).toMatchObject([{ id, title: 'Fixture Agent', configuration: { settingsKey: 'fixtureAgent',
    editor: { rows: [[{ key: 'verbose', kind: 'boolean' }]] } } }])
  expect(await inventory.refreshIfStale(id)).toMatchObject({ state: 'available', binaryPath: binary })

  const resolver = new DefaultTargetResolver({ registry, resolveProviderOptions: (id, { executor }, placement) =>
    catalog.resolveOptions(id, executor, placement) })
  const local = resolver.resolve({ ...input(id), settings: { ...settings, executor } })
  if (!local.ok) throw new Error(local.error.message)
  expect(local.plan.runtimeOptions).toEqual({ limit: 0, verbose: false })
  expect(catalog.resolveRuntime(id, local.plan.target.runtimeId, executor, { stateDir: root,
    cachedBinaryPath: providerId => inventory.status(providerId)?.binaryPath,
  })).toMatchObject({ installationRef: binary, configRevision: local.plan.runtimeConfigRevision })

  const remote = createRemoteProviders('node-1', root, catalog)
  expect(await remote.probeRuntime()).toMatchObject([{ providerId: id, probe: { state: 'available', binaryVersion: '1.2.3' } }])
  const target = { ...local.plan.target, placement: 'remote' as const, nodeId: 'node-1' }
  expect(catalog.resolveOptions(id, executor, 'remote')).toEqual({ limit: 2, verbose: false })
  expect(() => remote.assertOptions({ target, runtimeOptions: { limit: 0, verbose: false } })).not.toThrow()
  const invalidOptions: JsonValue[] = [{ verbose: 'false' }, { binary }, { limit: -1 }]
  for (const runtimeOptions of invalidOptions) {
    expect(() => remote.assertOptions({ target, runtimeOptions })).toThrow('CONFIG_MISMATCH')
  }
  expect(probe).toHaveBeenCalledTimes(2)
})

it('keeps the ticket’s remote worker when the profile changed before the first run was recorded', () => {
  const { registry } = registryForHost()
  const resolver = new DefaultTargetResolver({ registry })
  const context = input('codex')
  const ticket = { ...context.ticket, executionRoute: {
    targetId: 'windows-worker', kind: 'hosted-agent', providerId: 'gemini', nodeId: 'win-01',
    selectedBy: 'policy', policyVersion: 'previous',
  } } as const
  expect(resolver.resolve({ ...context, ticket })).toMatchObject({ ok: true, plan: { target: {
    id: 'windows-worker', providerId: 'gemini', placement: 'remote', nodeId: 'win-01',
  } } })
})

it('keeps the original node during resume and never borrows another adapter’s capabilities', () => {
  const { registry } = registryForHost()
  const resolver = new DefaultTargetResolver({ registry })
  const original = resolver.resolve({ ...input('codex'), settings: SettingsSchema.parse({ executor: { routing: hostedRouting('kimi', 'node-1') } }) })
  if (!original.ok) throw new Error(original.error.message)
  const next = { ...input('claude-code'), priorTarget: original.plan.target }
  expect(resolver.resolve(next)).toMatchObject({ ok: true, plan: { target: original.plan.target, requirements: { resume: 'host-context' } } })
  for (const list of [[], registry.list().filter(p => p.id !== 'kimi')]) {
    expect(new DefaultTargetResolver({ registry: { list: () => list } }).resolve(next))
      .toMatchObject({ ok: false, error: { code: 'ADAPTER_UNAVAILABLE', retryable: false, message: expect.stringContaining('kimi') } })
  }
  for (const defaultRequirements of [{ requireImages: true }, { allowInternalSubagents: false }]) {
    expect(new DefaultTargetResolver({ registry, defaultRequirements }).resolve(next)).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNSUPPORTED' } })
  }
})

it('shares a lazy discovery across the real management API and refreshes the installed list on demand', async () => {
  let installed = false
  const probe = vi.spyOn(acp, 'discoverAcpRuntime').mockImplementation(async ({ id }) => installed && id === 'opencode'
    ? installedProviderRuntime(join(root, id)) : missingProviderRuntime)
  vi.spyOn(codex, 'discoverCodexRuntime').mockResolvedValue({ ...missingProviderRuntime, codexHome: '/native-codex' })
  vi.spyOn(claude, 'discoverClaudeRuntime').mockResolvedValue(missingProviderRuntime)
  const h = await startRuntime()
  try {
    expect(probe).not.toHaveBeenCalled()
    expect(await h.api('GET', 'execution/codex-runtime')).toMatchObject({ body: { codexHome: '/native-codex' } })
    expect(probe).not.toHaveBeenCalled()
    const path = 'execution/provider-runtimes'
    const opencode = (state: string) => ({ body: { providers: expect.arrayContaining([expect.objectContaining({ id: 'opencode', state })]) } })
    expect(await h.api('GET', path)).toMatchObject(opencode('missing'))
    installed = true
    expect(await h.api('GET', path)).toMatchObject(opencode('missing'))
    expect(probe).toHaveBeenCalledTimes(ACP_CLI_PROVIDERS.length)
    expect(await h.api('GET', path + '?refresh=1')).toMatchObject(opencode('available'))
    expect(probe).toHaveBeenCalledTimes(ACP_CLI_PROVIDERS.length * 2)
    expect(await h.api('GET', 'execution/cli-runtimes')).toMatchObject({ body: { providers: expect.arrayContaining([
      expect.objectContaining({ id: 'opencode', available: true, binary: join(root, 'opencode') }),
    ]) } })
  } finally { await h.stop() }
})
