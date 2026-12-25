/** Write-only credentials across model resources, management settings, saved drafts, and revision history. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Settings, SettingsConflict, type SettingsHost } from '../src/app/settings.ts'
import { Store } from '../src/app/store.ts'
import { settingsView } from '../src/app/views/settings.ts'
import { policyHistory } from '../src/app/settings-history.ts'
import { readResource, type ResourceHost } from '../src/app/resources.ts'
import { SettingsSchema } from '../src/policy.ts'
import { repositoryKind } from '../src/sources/repo/index.ts'
import { dingtalkKind } from '../src/sources/dingtalk/index.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { redactSourceConfig, resolveSecretEdits, safeSourceDraft } from '../src/sources/secrets.ts'

let directory: string, store: Store, sources: SourceRegistry, settings: Settings
let host: SettingsHost
const PAT = 'sentinel-original-pat', SECRET = 'sentinel-bot-secret'
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'superagent-secrets-'))
  store = new Store(join(directory, 'state.sqlite'))
  store.saveSettings(SettingsSchema.parse({ sources: {
    github: { enabled: true, config: { provider: 'gitea', baseUrl: 'https://git.example', repository: 'acme/repo', token: PAT } },
    dingtalk: { enabled: false, config: { clientId: 'bot-id', clientSecret: SECRET } },
    missing: { enabled: false, config: { token: 'orphan-pat', nested: { password: 'orphan-password' }, label: 'keep' } },
  } }))
  sources = new SourceRegistry(() => store.settings())
  sources.register(repositoryKind); sources.register(dingtalkKind)
  host = { store, sources, engine: { policyChanged: vi.fn(), recheckAuthorizations: vi.fn() }, lifetime: new AbortController().signal,
    context: { llm: { resolveCallConfig: vi.fn(async (model: unknown) => model) } },
    setup: { configured: () => true, checkAccounts: vi.fn(async () => {}), restart: vi.fn(), blockCommands: vi.fn(async () => {}) },
    sessions: { notify: vi.fn(), delivery: async () => 'injected' }, requestPass: vi.fn(),
  } as unknown as SettingsHost
  settings = new Settings(host)
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

it('returns only credential status to panel and model readers, including unknown source configs', async () => {
  const view = settingsView(store, sources, {}, {}, directory)
  const model = await readResource({ settings, masterId: 'main' } as unknown as ResourceHost,
    'settings/source:github', 0, undefined)
  const exposed = JSON.stringify([view, model, settings.block('source:dingtalk'), settings.block('source:missing')])
  for (const secret of [PAT, SECRET, 'orphan-pat', 'orphan-password']) expect(exposed).not.toContain(secret)
  expect(view.sources.find(source => source.id === 'github')).toMatchObject({ value: { config: { token: '' } }, secrets: { token: true } })
  expect(settings.block('source:dingtalk')).toMatchObject({ secrets: { clientSecret: true } })
  expect(store.settings().sources.github!.config.token).toBe(PAT)
})

function configureRemote(remoteServer: unknown) {
  const current = store.settings()
  return store.saveSettings({ ...current, executor: { ...current.executor, remoteServer } }).executor.remoteServer!
}

it('returns only direct token positions to the panel and keeps remote connections out of both model resources', async () => {
  const remote = configureRemote({ clientEnabled: true, clients: [
    { url: 'ws://one/ws/nodes' }, { url: 'ws://two/ws/nodes', token: 'sentinel-two', enabled: false },
    { url: 'wss://three/ws/nodes', token: 'sentinel-three' },
  ], hub: { enabled: true, token: 'hub-only' }, tokens: ['listen-only'] })
  const panel = settingsView(store, sources, {}, {}, directory).blocks.executor
  expect(panel.directTokenIndices).toEqual([1, 2])
  expect(JSON.stringify(panel)).not.toContain('sentinel-')
  expect(panel.value.remoteServer?.clients?.[1]).toEqual({ url: 'ws://two/ws/nodes', enabled: false })
  const reader = { settings, masterId: 'main' } as unknown as ResourceHost
  for (const path of ['settings', 'settings/executor']) {
    const result = JSON.stringify(await readResource(reader, path, 0, undefined))
    expect(result).toContain('maxWorkers')
    expect(result).not.toContain('remoteServer')
    expect(result).not.toContain('sentinel-')
  }
  const block = settings.block('executor')
  await settings.save('executor', block.value, block.revision, 'tool')
  expect(store.blockRevision('executor')).toBe(block.revision)
  await settings.save('executor', { ...settings.view().executor.value, maxWorkers: 5 }, block.revision, 'tool')
  expect(store.settings().executor).toMatchObject({ maxWorkers: 5, remoteServer: remote })
  const revision = store.blockRevision('executor')
  for (const origin of ['tool', 'sync'] as const) {
    await expect(settings.save('executor', { ...settings.view().executor.value, remoteServer: { clients: [] } }, revision, origin))
      .rejects.toMatchObject({ code: 'panelOnlyEnvironment' })
  }
  expect(store.settings().executor.remoteServer).toEqual(remote)
})

it('reserves CI checks and semantic Watchdog for operators across model reads, partial saves, replacement and removal', async () => {
  const semanticWatchdog = { enabled: true, model: { provider: 'patrol-only', model: 'private-model' }, dailyLimit: 7 }
  const ciTrial = { enabled: true, origin: { provider: 'gitea', baseUrl: 'https://git.example', repository: 'acme/repo' },
    branch: 'main', check: 'lint', argv: ['/usr/bin/ci-only'], timeoutSeconds: 60,
    docker: { mirror: '/srv/private-mirror.git', image: `acme/lint@sha256:${'a'.repeat(64)}` } }
  const save = (patch: Record<string, unknown>, origin: 'panel' | 'tool' | 'sync') => {
    const { value, revision } = settings.view().executor
    return settings.save('executor', { ...value, ...patch }, revision, origin)
  }
  await save({ semanticWatchdog, ciTrial }, 'panel')
  expect(host.context.llm.resolveCallConfig).toHaveBeenCalledWith(semanticWatchdog.model)
  expect(settingsView(store, sources, {}, {}, directory).blocks.executor.value).toMatchObject({ semanticWatchdog, ciTrial })
  const history = policyHistory(store, sources, 'v')
  expect(history.items[0]?.changes).toEqual(expect.arrayContaining([{ code: 'semanticWatchdog' }, { code: 'ciTrial' }]))
  expect(JSON.stringify(history)).not.toMatch(/patrol-only|private-model|ci-only|private-mirror/)
  const reader = { settings, masterId: 'main' } as unknown as ResourceHost
  for (const path of ['settings', 'settings/executor']) {
    const result = JSON.stringify(await readResource(reader, path, 0, undefined))
    expect(result).toContain('maxWorkers')
    expect(result).not.toMatch(/semanticWatchdog|ciTrial|patrol-only|private-model|ci-only|private-mirror/)
  }
  await save({ maxWorkers: 5 }, 'tool')
  expect(store.settings().executor).toMatchObject({ maxWorkers: 5, semanticWatchdog, ciTrial })
  const revision = store.blockRevision('executor')
  for (const origin of ['tool', 'sync'] as const) {
    for (const patch of [{ semanticWatchdog: { ...semanticWatchdog, dailyLimit: 96 } }, { ciTrial: { ...ciTrial, argv: ['/bin/other'] } },
      { semanticWatchdog: null }, { ciTrial: null }]) {
      await expect(save(patch, origin)).rejects.toMatchObject({ code: 'panelOnlyEnvironment' })
    }
  }
  expect(store.blockRevision('executor')).toBe(revision)
  expect(host.context.llm.resolveCallConfig).toHaveBeenCalledTimes(1)
  await save({ ciTrial: null }, 'panel')
  expect(store.settings().executor).not.toHaveProperty('ciTrial')
  expect(store.settings().executor.semanticWatchdog).toEqual(semanticWatchdog)
  await save({ semanticWatchdog: null }, 'panel')
  expect(store.settings().executor).not.toHaveProperty('semanticWatchdog')
  expect(store.settings().executor.maxWorkers).toBe(5)
})

it('rejects a missing or unavailable semantic Watchdog model before enabling or changing the saved revision', async () => {
  const { value, revision } = settings.view().executor
  const save = (semanticWatchdog: unknown) => settings.save('executor', { ...value, semanticWatchdog }, revision, 'panel')
  for (const model of [undefined, null, { provider: 'host', model: '  ' }]) {
    await expect(save({ enabled: true, model })).rejects.toMatchObject({ name: 'ZodError' })
  }
  expect(host.context.llm.resolveCallConfig).not.toHaveBeenCalled()
  vi.mocked(host.context.llm.resolveCallConfig).mockRejectedValueOnce(new Error('private provider details'))
  await expect(save({ enabled: true, model: { provider: 'not-configured', model: 'missing' } }))
    .rejects.toMatchObject({ code: 'modelUnavailable' })
  expect(store.blockRevision('executor')).toBe(revision)
  expect(store.settings().executor.semanticWatchdog).toBeUndefined()
  expect(host.sessions.notify).not.toHaveBeenCalled()
})

it('keeps omitted direct credentials by normalized URL, never by position, and respects replacement, explicit clearing and deletion', async () => {
  configureRemote({ clientEnabled: true, clients: [
    { url: 'ws://one/ws/nodes', token: 'sentinel-one' }, { url: 'wss://two/ws/nodes', token: 'sentinel-two' },
    { url: 'ws://three/ws/nodes', token: 'sentinel-three' }, { url: 'ws://four/ws/nodes?zone=blue', token: 'sentinel-four' },
  ] })
  const save = (remoteServer: unknown) => settings.save('executor', { ...settings.view().executor.value, remoteServer },
    store.blockRevision('executor'), 'panel')
  await save({ clientEnabled: false })
  expect(store.settings().executor.remoteServer?.clients?.map(client => client.token))
    .toEqual(['sentinel-one', 'sentinel-two', 'sentinel-three', 'sentinel-four'])
  await save({ clients: [
    { url: 'WSS://TWO:443/ws/nodes', enabled: false }, { url: 'ws://one/ws/nodes', token: '' },
    { url: 'ws://three/ws/nodes', token: 'rotated' }, { url: 'ws://four/ws/nodes?zone=green' },
  ] })
  expect(store.settings().executor.remoteServer?.clients?.map(client => client.token)).toEqual(['sentinel-two', '', 'rotated', undefined])
  expect(settingsView(store, sources, {}, {}, directory).blocks.executor.directTokenIndices).toEqual([0, 2])
  await save({ clients: [] })
  expect(store.settings().executor.remoteServer).toMatchObject({ clients: [], endpointUrl: '', clientToken: '' })
})

it('retains the legacy direct credential when saving other fields or migrating to the first list entry', async () => {
  const legacy = configureRemote({ enabled: true, mode: 'client', endpointUrl: 'ws://legacy/ws/nodes', clientToken: 'legacy-token' })
  const panel = settingsView(store, sources, {}, {}, directory).blocks.executor
  expect(panel.directTokenIndices).toEqual([0])
  expect(panel.value.remoteServer).not.toHaveProperty('clientToken')
  expect(JSON.stringify(panel)).not.toContain('legacy-token')
  await settings.save('executor', { ...panel.value, maxWorkers: 5 }, panel.revision, 'panel')
  expect(store.settings().executor.remoteServer).toEqual(legacy)
  const remoteServer = { clients: [{ url: 'ws://legacy:80/ws/nodes' }, { url: 'ws://other/ws/nodes' }] }
  await settings.save('executor', { ...panel.value, remoteServer }, store.blockRevision('executor'), 'panel')
  expect(store.settings().executor.remoteServer).toMatchObject({ endpointUrl: '', clientToken: '', clients: [
    { url: 'ws://legacy:80/ws/nodes', token: 'legacy-token' }, { url: 'ws://other/ws/nodes' },
  ] })
  expect(store.settings().executor.remoteServer?.clients?.[1]).not.toHaveProperty('token')
})

it('keeps omitted or blank credentials when an older client saves another field', async () => {
  const block = settings.block('source:github')
  const value = block.value as { enabled: boolean; config: Record<string, unknown> }
  await settings.save('source:github', { ...value, config: { ...value.config, pollSeconds: 120 } }, block.revision, 'panel')
  expect(store.settings().sources.github!.config).toMatchObject({ token: PAT, pollSeconds: 120 })
  expect(host.setup.checkAccounts).not.toHaveBeenCalled()
  expect(resolveSecretEdits({ token: '  ' }, { token: PAT })).toEqual({ token: PAT })
  expect(resolveSecretEdits({}, { token: PAT })).toEqual({ token: PAT })
  expect(resolveSecretEdits({ token: '••••••' }, { token: PAT })).toEqual({ token: PAT })
})

it('validates replacements before saving, keeps the old credential on failure, and only deletes explicitly', async () => {
  const block = settings.block('source:github')
  const value = block.value as { enabled: boolean; config: Record<string, unknown> }
  vi.mocked(host.setup.checkAccounts).mockRejectedValueOnce(new Error('invalid credential'))
  await expect(settings.save('source:github', { ...value, config: { ...value.config, token: 'bad-pat' } }, block.revision, 'panel'))
    .rejects.toThrow('invalid credential')
  expect(store.settings().sources.github!.config.token).toBe(PAT)
  await settings.save('source:github', { ...value, config: { ...value.config, token: { value: 'new-pat' } } }, block.revision, 'panel')
  expect(store.settings().sources.github!.config.token).toBe('new-pat')
  await expect(settings.save('source:github', value, block.revision, 'panel')).rejects.toThrow(SettingsConflict)
  await settings.save('source:github', { ...value, config: { ...value.config, token: { clear: true } } },
    store.blockRevision('source:github'), 'panel')
  expect(store.settings().sources.github!.config.token).toBe('')
})

it('does not let tool-origin callers replace or delete credentials', async () => {
  for (const [id, field] of [['github', 'token'], ['dingtalk', 'clientSecret']]) {
    const block = settings.block(`source:${id}`)
    const value = block.value as { enabled: boolean; config: Record<string, unknown> }
    for (const secret of ['new', { clear: true }]) {
      await expect(settings.save(`source:${id}`, { ...value, config: { ...value.config, [field!]: secret } }, block.revision, 'tool'))
        .rejects.toMatchObject({ code: 'panelOnlyAccounts' })
    }
  }
  expect(store.settings().sources.github!.config.token).toBe(PAT)
})

it('allows model edits of ordinary fields on a legacy GitHub config without any token field', async () => {
  const old = store.settings()
  store.saveSettings({ ...old, sources: { github: { enabled: true, config: { repository: 'acme/repo', cli: '/bin/gh-agent' } } } })
  const block = settings.block('source:github')
  const value = block.value as { enabled: boolean; config: Record<string, unknown> }
  await settings.save('source:github', { ...value, config: { ...value.config, pollSeconds: 120 } }, block.revision, 'tool')
  expect(store.settings().sources.github!.config).toMatchObject({ provider: 'github', token: '', pollSeconds: 120 })
})

it('enables the gate for manual review and prevents tools or older clients from removing it', async () => {
  const initial = store.settings().executor
  const revision = () => store.blockRevision('executor')
  await settings.save('executor', { ...initial, manualReviewOnly: true }, revision(), 'panel')
  expect(store.settings().executor).toMatchObject({ reviewGate: true, manualReviewOnly: true })
  expect(policyHistory(store, sources, 'v').items[0]!.changes).toContainEqual({ code: 'manualReviewOnly', from: false, to: true })
  for (const change of [{ manualReviewOnly: false }, { reviewGate: false }, { manualReviewOnly: false, reviewGate: false }]) {
    await expect(settings.save('executor', { ...store.settings().executor, ...change }, revision(), 'tool'))
      .rejects.toMatchObject({ code: 'panelOnlyReview' })
  }
  await settings.save('executor', { maxWorkers: 5 }, revision(), 'tool')
  expect(store.settings().executor).toMatchObject({ maxWorkers: 5, reviewGate: true, manualReviewOnly: true })
  await settings.save('executor', { ...initial, maxWorkers: 4 }, revision(), 'panel')
  expect(store.settings().executor).toMatchObject({ maxWorkers: 4, reviewGate: true, manualReviewOnly: true })
  await settings.save('executor', { ...initial, manualReviewOnly: false }, revision(), 'panel')
  expect(store.settings().executor).toMatchObject({ reviewGate: false, manualReviewOnly: false })
})

it('redacts credential rotation history and audits executor safety switches', () => {
  const old = store.settings()
  store.saveSettings({ ...old, sources: { ...old.sources, github: { ...old.sources.github!,
    config: { ...old.sources.github!.config, token: 'new-pat' } }, dingtalk: { ...old.sources.dingtalk!,
      config: { ...old.sources.dingtalk!.config, clientSecret: 'new-bot-secret' } } },
    executor: { ...old.executor, reviewGate: true, allowInternalSubagents: false, watchdogMinutes: 0, worktreeTtlDays: 0 } })
  const history = policyHistory(store, sources, 'v')
  const exposed = JSON.stringify(history)
  for (const secret of [PAT, SECRET, 'new-pat', 'new-bot-secret']) expect(exposed).not.toContain(secret)
  expect(history.items[0]!.changes).toEqual(expect.arrayContaining([
    { code: 'sourceSecret', source: 'github', field: 'token' },
    { code: 'sourceSecret', source: 'dingtalk', field: 'clientSecret' },
    { code: 'reviewGate', from: false, to: true },
    { code: 'allowInternalSubagents', from: true, to: false },
    { code: 'watchdogMinutes', from: 10, to: 0 },
    { code: 'worktreeTtlDays', from: 7, to: 0 },
  ]))
})

it('sanitizes legacy browser draft baselines and values without losing unrelated edits', () => {
  const value = { enabled: true, config: { token: 'new-pat', pollSeconds: 120 } }
  expect(safeSourceDraft(value, repositoryKind.fields)).toEqual({ enabled: true, config: { token: '', pollSeconds: 120 } })
  expect(redactSourceConfig({ extension: { access_token: PAT } })).toEqual({ extension: { access_token: '' } })
  expect(value.config.token).toBe('new-pat')
})
