import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { MANAGEMENT_ACTION_BYTES } from '@superagent-studio/contracts/management-preview'
import { defaultLocalProviderCatalog } from '../src/providers/registry.ts'
import type { ProviderRuntimeStatus } from '../src/providers/shared/discovery.ts'
import { NodeAgentConfigStore } from '../src/remote/management/agent-config-store.ts'
import { NodeAgentConfigService } from '../src/remote/management/agent-config.ts'
import { providerManagementInfo, runProviderOperation } from '../src/remote/management/provider-operations.ts'
import * as cli from '../src/remote/management/cli-installer.ts'
import * as tests from '../src/remote/management/model-test.ts'

const cleanup: Array<() => void> = []
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  for (const done of cleanup.splice(0)) done()
})

function fixture(runtime?: ProviderRuntimeStatus) {
  const db = new DatabaseSync(':memory:')
  const stateDir = mkdtempSync(join(tmpdir(), 'provider-ops-'))
  cleanup.push(() => { db.close(); rmSync(stateDir, { recursive: true, force: true }) })
  const nodeAgentConfig = new NodeAgentConfigService(new NodeAgentConfigStore(db), defaultLocalProviderCatalog,
    { 'claude-code': { permissionMode: ['dontAsk'] } }, () => runtime)
  const source = { stateDir, nodeAgentConfig, nodeId: 'fixture', refresh: vi.fn(async () => {}), runningCount: vi.fn(() => 0) }
  const abort = new AbortController()
  const run = (action: string, body?: Record<string, unknown>, providerId = 'codex', actor = 'direct:project') =>
    runProviderOperation(source, actor, { action, providerId, body }, abort.signal)
  return { run, source, abort }
}

it('keeps CLI paths, CLI config files and previous credentials out of remote provider results', async () => {
  const { run, source } = fixture()
  const dir = join(source.stateDir, 'agent-homes', 'codebuddy')
  vi.stubEnv('DSH_SUPERAGENT_CODEBUDDY_HOME', undefined)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ models: [{ id: 'unmanaged', apiKey: 'other-local-value' }] }))
  const saved = await run('modelProvider.save', {
    mode: 'provider', api: 'openai-completions', baseURL: 'https://example.test/v1', apiKey: 'sample-credential', model: 'first',
  }, 'codebuddy')
  expect(source.refresh).toHaveBeenCalledOnce()
  const view = await run('modelProvider.get', undefined, 'codebuddy')
  expect(view).toMatchObject({ mode: 'provider', model: 'first', previewFiles: [], hasApiKey: true, apiKeyPreview: '***' })
  const info = providerManagementInfo(source.stateDir, 'codebuddy', {
    source: 'system-path', checkedAt: 'today', state: 'available', binaryPath: join(dir, 'binary'),
    authentication: 'required', homeDir: dir, defaultModel: 'second',
  })
  expect(info).toMatchObject({ configurable: true, models: ['second', 'first'], modelCount: 2, installable: true })
  expect(JSON.stringify([saved, view, info])).not.toMatch(/sample-credential|other-local-value|provider-ops-|unmanaged/)
})

it('binds saved credentials to the same protocol and normalized address on save and model discovery', async () => {
  const { run } = fixture()
  vi.stubEnv('DSH_SUPERAGENT_CODEX_HOME', undefined)
  const endpoint = { api: 'openai-responses', baseURL: 'https://example.test/v1' }
  const save = { ...endpoint, mode: 'provider', model: 'first' }
  await run('modelProvider.save', { ...save, apiKey: 'sample-secret' })
  const upstream = vi.fn(async () => Response.json({ data: [{ id: 'first' }, { id: 'sample-secret' }] }))
  vi.stubGlobal('fetch', upstream)
  for (const change of [{ baseURL: 'https://different.example.test/v1' }, { baseURL: 'https://example.test/other' },
    { api: 'openai-completions' }]) {
    await expect(run('modelProvider.save', { ...save, ...change })).rejects.toThrow('重新填写')
    await expect(run('modelProvider.fetch', { ...endpoint, ...change })).rejects.toThrow('重新填写')
  }
  expect(upstream).not.toHaveBeenCalled()
  await expect(run('modelProvider.fetch', { ...endpoint, baseURL: endpoint.baseURL + '/' })).resolves.toMatchObject({ models: ['first'] })
  expect(upstream).toHaveBeenCalledWith(endpoint.baseURL + '/models', expect.objectContaining({
    redirect: 'error', headers: expect.objectContaining({ authorization: 'Bearer sample-secret' }),
  }))
  upstream.mockRejectedValueOnce(new Error('private error'))
  await expect(run('modelProvider.fetch', endpoint)).rejects.toThrow(/^拉取模型失败(?!.*private error)/)
  await expect(run('modelProvider.save', { mode: 'cli' })).resolves.toMatchObject({ config: { mode: 'cli', hasApiKey: true } })
  expect(process.env.DSH_SUPERAGENT_CODEX_HOME).toBeUndefined()
  await expect(run('modelProvider.save', save)).resolves.toMatchObject({ config: { mode: 'provider', hasApiKey: true } })
  await expect(run('modelProvider.save', { ...save, baseURL: 'https://other.test', apiKey: 'replacement' }))
    .resolves.toMatchObject({ config: { baseURL: 'https://other.test', hasApiKey: true } })
  await expect(run('modelProvider.fetch', endpoint)).rejects.toThrow('重新填写')
})

it('limits oversized suggestions while retaining the current and inherited choices and all 100 selected models', async () => {
  const ids = Array.from({ length: 300 }, (_, i) => String(i).padStart(200, 'm'))
  const models = ids.slice(0, 100)
  const selected = models[99]!, inherited = models[98]!
  const { run, source } = fixture({
    source: 'system-path', checkedAt: 'today', state: 'available', authentication: 'unknown', defaultModel: inherited,
    models: models.map(slug => ({ slug, supportedReasoningLevels: ['minimal', 'low', 'medium', 'high', 'xhigh'] })),
  })
  vi.stubEnv('DSH_SUPERAGENT_CODEX_HOME', undefined)
  const endpoint = { api: 'openai-responses', baseURL: 'https://example.test/v1' }
  const saved = await run('modelProvider.save', { ...endpoint, mode: 'provider', model: models[0], models, apiKey: 'sample-secret' })
  expect(saved).toMatchObject({ config: { models } })
  const upstream = vi.fn(async () => Response.json({ data: ids }))
  vi.stubGlobal('fetch', upstream)
  const fits = (value: unknown) => expect(Buffer.byteLength(JSON.stringify({ ok: true, value }))).toBeLessThanOrEqual(MANAGEMENT_ACTION_BYTES)
  const suggestions = await run('modelProvider.fetch', endpoint)
  fits(suggestions)
  expect(suggestions).toMatchObject({ models: expect.arrayContaining(models) })
  const { revision, schemaVersion } = source.nodeAgentConfig.get({ providerId: 'codex' }).snapshot
  await run('config.apply', { baseRevision: revision, schemaVersion, operationId: 'set-selected-model', patch: { set: { model: selected }, unset: [] } })
  const form = await run('config.get')
  fits(form)
  expect(form).toMatchObject({ result: { effective: { model: selected }, nativeDefaultModel: inherited,
    models: expect.arrayContaining([selected, inherited]),
    modelChoices: expect.arrayContaining([expect.objectContaining({ model: selected }), expect.objectContaining({ model: inherited })]),
  } })
})

it('retains node policies, optimistic revisions and per-actor operation receipts', async () => {
  const { run, source } = fixture()
  const id = 'claude-code'
  const { revision, schemaVersion } = source.nodeAgentConfig.get({ providerId: id }).snapshot
  const change = { baseRevision: revision, schemaVersion, operationId: 'operation-1', patch: { set: { permissionMode: 'dontAsk' }, unset: [] } }
  await expect(run('config.apply', { ...change, operationId: 'operation-0', patch: { set: { permissionMode: 'acceptEdits' }, unset: [] } }, id))
    .resolves.toMatchObject({ result: { status: 'rejected', error: { code: 'policyDenied' } } })
  const applied = await run('config.apply', change, id)
  expect(applied).toMatchObject({ ok: true, result: { status: 'applied' } })
  await expect(run('config.apply', change, id)).resolves.toEqual(applied)
  await expect(run('config.apply', change, id, 'other:project')).resolves.toMatchObject({ result: { error: { code: 'revisionConflict' } } })
  await expect(run('config.get', undefined, id)).resolves.toMatchObject({ result: { effective: { permissionMode: 'dontAsk' } } })
})

it('only installs registered packages on an idle node and does not return npm diagnostics', async () => {
  const { run, source } = fixture()
  const install = vi.spyOn(cli, 'installManagedCli').mockRejectedValue(new Error('sensitive npm output'))
  await expect(run('cli.install', { package: 'other' })).rejects.toThrow('不接受额外参数')
  await expect(run('cli.uninstall')).rejects.toThrow('不能通过节点托管')
  source.runningCount.mockReturnValueOnce(1)
  await expect(run('cli.install')).rejects.toThrow('运行中的任务')
  expect(install).not.toHaveBeenCalled()
  await expect(run('cli.install')).rejects.toThrow(/^CLI 操作失败，.*权限。$/)
  expect(install).toHaveBeenCalledWith(source.stateDir, 'codex')
})

it('only runs the node-discovered model test and cancels it on disconnect', async () => {
  const { run, source, abort } = fixture()
  const binaryPath = join(source.stateDir, 'test-cli')
  vi.spyOn(defaultLocalProviderCatalog.get('codex')!.discovery!, 'probe').mockResolvedValue({
    binaryPath, state: 'available', source: 'system-path', checkedAt: 'today', authentication: 'unknown',
  })
  const started = Promise.withResolvers<void>()
  vi.spyOn(tests, 'runAgentModelTest').mockImplementation(async (_input, runtime, signal) => {
    expect(runtime.binary).toBe(binaryPath)
    started.resolve()
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    signal.throwIfAborted()
    throw new Error('unexpected')
  })
  await expect(run('modelTest.run', { binary: 'another-cli' })).rejects.toThrow('请求无效')
  const test = run('modelTest.run', { sample: 'reasoning', model: 'first' })
  await started.promise
  await expect(run('modelTest.run')).resolves.toMatchObject({ result: { error: { code: 'busy' } } })
  abort.abort()
  await expect(test).resolves.toMatchObject({ result: { error: { code: 'cancelled' } } })
})
