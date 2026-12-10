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
  host = { store, sources, lifetime: new AbortController().signal,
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
