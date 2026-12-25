import { expect, it, onTestFinished, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { z } from 'zod'
import { panelExecutorSettings } from '../src/app/executor-settings.ts'
import { registerHttp } from '../src/app/http.ts'
import { ExecutionReadDenied } from '../src/app/remote-execution-authorization.ts'
import { JsonRpcRemoteError } from '@superagent-studio/agent-host/remote/json-rpc-peer'
import { REMOTE_ERROR_CODES } from '@superagent-studio/contracts/remote-protocol'
import { PromptConflict } from '../src/app/prompts.ts'
import { Settings, SettingsConflict, type SettingsHost } from '../src/app/settings.ts'
import { Store } from '../src/app/store.ts'
import type { HttpHost } from '../src/app/http.ts'
import { MemoryRepositories, type Ticket } from '@superagent-studio/core'
import { Commands } from '../src/infra/commands.ts'
import { agentConfigurations } from '@superagent-studio/agent-host/providers/configurations'
import { createAgentConfigurationRegistry, profileOverrideValues } from '@superagent-studio/contracts/agent-defaults'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'
import * as forge from '../src/sources/repo/review.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { feishu } from './fixtures/host.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1') {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('holds Manager defaults separately from Profile overrides and applies them only to local execution', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'superagent-http-defaults-'))
  const store = new Store(join(directory, 'state.sqlite'))
  onTestFinished(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  store.saveSettings({ executor: { codex: { model: '' } } })
  const settings = new Settings({ store, lifetime: new AbortController().signal,
    setup: { configured: () => true }, sessions: { notify: vi.fn(), delivery: async () => 'injected' }, requestPass: vi.fn(),
  } as unknown as SettingsHost)
  const call = serve({ store, settings })
  const path = 'execution/agent-defaults'
  const snapshot = { agentId: 'codex', schemaVersion: 1, revision: 'a'.repeat(64),
    values: { model: 'manager-model', reasoningEffort: 'high', sandbox: 'read-only' } }
  for (const invalid of [{ values: { auth: 'provider' } }, { values: { model: 'C:/node/local/model' } }, { schemaVersion: 100 }]) {
    expect(await call('PUT', path, { revision: 0, defaults: [{ ...snapshot, ...invalid }] })).toMatchObject({ status: 400 })
  }

  expect(await call('PUT', path, { revision: 0, defaults: [snapshot] })).toMatchObject({ status: 200, body: { revision: 1 } })
  expect(await call('GET', path)).toMatchObject({ status: 200, body: { defaults: [snapshot], overrides: { codex: ['model'] } } })
  expect(store.settings().executor.codex).toEqual({ model: '' })
  expect(agentConfigurations.resolve('codex', store.settings().executor)).toEqual({ model: '', reasoningEffort: 'high', sandbox: 'read-only' })
  expect(agentConfigurations.resolve('codex', store.settings().executor, 'remote')).toEqual({ model: '', reasoningEffort: '', sandbox: 'workspace-write' })
  const empty = { ...snapshot, revision: 'b'.repeat(64), values: {} }
  expect(await call('PUT', path, { revision: 0, defaults: [empty] })).toMatchObject({ status: 409 })
  expect(await call('GET', path)).toMatchObject({ body: { defaults: [snapshot] } })

  const { value } = panelExecutorSettings(store.settings().executor)
  expect(await call('PUT', 'settings/executor', { revision: store.blockRevision('executor'), value: { ...value, codex: {} } }))
    .toMatchObject({ status: 200 })
  expect(agentConfigurations.resolve('codex', store.settings().executor)?.model).toBe('manager-model')
  expect(await call('PUT', path, { revision: store.blockRevision('executor'), defaults: [empty] })).toMatchObject({ status: 200 })
  expect(await call('GET', path)).toMatchObject({ body: { defaults: [], overrides: { codex: [] } } })
  expect(agentConfigurations.resolve('codex', store.settings().executor)).toEqual({ model: '', reasoningEffort: '', sandbox: 'workspace-write' })
})

it('picks up a new agent and field types from a configuration registration', () => {
  const fields = z.strictObject({ limit: z.number().int().positive().optional(), verbose: z.boolean().optional() })
  const definitions = [{
    providerId: 'fixture-agent', settingsKey: 'fixtureAgent', snapshotVersion: 2,
    profileSchema: fields, snapshotValues: fields, defaults: { limit: 2, verbose: true },
  }] as const
  const catalog = createAgentConfigurationRegistry(definitions)
  const configuration = z.strictObject({ ...catalog.profileOptions, managerAgentDefaults: catalog.snapshots })
  const snapshot = { agentId: 'fixture-agent', schemaVersion: 2, revision: 'c'.repeat(64), values: { limit: 4, verbose: true } }
  const input = configuration.parse({ fixtureAgent: { verbose: false }, managerAgentDefaults: [snapshot] })
  expect(catalog.supportedVersions).toEqual({ 'fixture-agent': 2 })
  expect(catalog.overrides(input)).toEqual({ 'fixture-agent': ['verbose'] })
  expect(profileOverrideValues(definitions, { ...input, unrelated: { verbose: true } })).toEqual({ fixtureAgent: { verbose: false } })
  expect(profileOverrideValues(definitions, { ...input, fixtureAgent: {} })).toEqual({})
  expect(catalog.resolve('fixture-agent', input)).toEqual({ limit: 4, verbose: false })
  expect(catalog.resolve('fixture-agent', input, 'remote')).toEqual({ limit: 2, verbose: false })
  expect(catalog.snapshots.safeParse([{ ...snapshot, values: { limit: '4' } }]).success).toBe(false)
})

it('distinguishes missing execution ownership from a temporary transcript read failure', async () => {
  const readAttemptTranscript = vi.fn()
    .mockRejectedValueOnce(new ExecutionReadDenied('OWNERSHIP_NOT_FOUND', 'Missing ownership'))
    .mockRejectedValueOnce(new JsonRpcRemoteError({ code: REMOTE_ERROR_CODES.REQUEST_TIMEOUT, message: 'Timed out',
      data: { code: 'REQUEST_TIMEOUT', message: 'Timed out', phase: 'observe', retryable: true } }))
  const call = serve({ store: { tickets: { get: () => ({ id: 't1' }) } }, executor: { readAttemptTranscript } })
  const path = 'tickets/t1/transcript?attemptId=att-11'
  expect(await call('GET', path)).toEqual({ status: 403, body: {
    error: 'OWNERSHIP_NOT_FOUND: Missing ownership', executionCode: 'OWNERSHIP_NOT_FOUND',
  } })
  expect(await call('GET', path)).toEqual({ status: 504, body: { error: 'Timed out', executionCode: 'REQUEST_TIMEOUT' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

it('binds panel decisions to the panel command and refuses caller-supplied reviewers', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { tickets: { get: (id: string) => id === 't1' ? { id: 't1', assignments: [] } : undefined },
      atomic: (run: () => void) => run(), settings: () => SettingsSchema.parse({}) },
    engine: { reviewTicketFromPanel: (id: string, decision: string, note?: string) => { seen.push({ id, decision, note }); return { id } } },
  })
  expect(await call('POST', 'tickets/t1/review', { decision: 'approve', reviewer: 'main' })).toMatchObject({ status: 400 })
  expect(await call('POST', 'tickets/t1/review', { decision: 'approve' })).toEqual({ status: 200, body: { reviewed: true } })
  expect(await call('POST', 'tickets/t1/review', { decision: 'reject', note: 'Fix lint' })).toEqual({ status: 200, body: { reviewed: true } })
  expect(await call('POST', 'tickets/missing/review', { decision: 'approve' })).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(seen).toEqual([{ id: 't1', decision: 'approve', note: undefined }, { id: 't1', decision: 'reject', note: 'Fix lint' }])
})

it('accepts only manual approval of the current version when recovering a closed report', async () => {
  const approvals: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => ({ id: 't1', ended: { outcome: 'merged' }, assignments: [{ report: { version: 'v2' } }] }) } },
    engine: { approveClosedReport: (...args: unknown[]) => { approvals.push(args) } },
  })
  for (const body of [{ decision: 'approve' }, { decision: 'approve', reportVersion: 'v1' }, { decision: 'reject', reportVersion: 'v2' }]) {
    expect((await call('POST', 'tickets/t1/review', body)).status).not.toBe(200)
  }
  expect(await call('POST', 'tickets/t1/review', { decision: 'approve', reportVersion: 'v2', note: 'checked' }))
    .toEqual({ status: 200, body: { reviewed: true } })
  expect(approvals).toEqual([['t1', 'v2', 'checked', undefined]])
})

function remoteReview() {
  const store = Object.assign(new MemoryRepositories(), { settings: () => SettingsSchema.parse({}) })
  const trigger = feishu('1', 'Fix login'), at = trigger.at, head = 'a'.repeat(40)
  const deployment = testDeployment({ provider: 'github' })
  const ticket: Ticket = {
    id: 't1', title: 'Fix login', createdAt: at, updatedAt: at, decisionId: 'd1', channels: [], inputs: [], undelivered: [],
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] },
    mandate: { actor: trigger.actor, strength: 'explicit', scope: 'Fix login', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'mention' } },
    executionRoute: { targetId: 'remote', kind: 'hosted-agent', nodeId: 'node-a', selectedBy: 'rule', policyVersion: 'v1' },
    execution: { directory: '/remote/checkout', name: 'fix-login', assignment: 'Fix login',
      repositoryOrigin: { provider: 'github', repository: deployment.repository } },
    assignments: [{ id: 'a1', createdAt: at, state: 'running', report: { state: 'ready', at, summary: 'Login fixed',
      version: 'v1', assignmentId: 'a1', pullNumber: 42, pullHead: head, commitSha: head } }],
  }
  store.triggers.save(trigger)
  store.tickets.save(ticket)
  const pull: forge.PullReview = { number: 42, state: 'open', head, base: 'b'.repeat(40), diff: 'diff --git a/file b/file',
    diffSha256: 'd'.repeat(64), truncated: false, checks: { head, checks: [], statuses: [{ context: 'lint', state: 'pending' }] } }
  const read = vi.spyOn(forge, 'readPullReview').mockResolvedValue(pull)
  onTestFinished(() => { read.mockRestore() })
  const engine = { reviewTicketFromPanel: vi.fn(), approveClosedReport: vi.fn() }
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const call = serve({ store, engine, commands, configured: () => true })
  return { call, ticket, store, engine, read, pull }
}

it.each(['open', 'closed'])('rechecks remote PR evidence before approving a %s ticket through HTTP', async state => {
  const { call, ticket, store, engine, read, pull } = remoteReview()
  if (state === 'closed') {
    ticket.ended = { by: 'executor', outcome: 'merged', at: ticket.updatedAt, reason: 'Merged' }
    store.tickets.save(ticket)
    pull.state = 'merged'
  }
  const approve = (fingerprint?: unknown) => call('POST', 'tickets/t1/review', { decision: 'approve', reportVersion: 'v1', fingerprint })
  const refused = { status: 400, body: { code: 'reviewEvidenceRequired' } }
  expect(await approve()).toMatchObject(refused)
  expect(read).not.toHaveBeenCalled()
  const first = await call('GET', 'tickets/t1/review/v1')
  expect(first).toMatchObject({ status: 200, body: { ticketId: 't1', reportVersion: 'v1', pull, problems: [], fingerprint: expect.any(String) } })
  pull.checks.statuses[0]!.state = 'success'
  expect(await approve(first.body.fingerprint)).toMatchObject(refused)
  expect(engine.reviewTicketFromPanel).not.toHaveBeenCalled()
  expect(engine.approveClosedReport).not.toHaveBeenCalled()
  const refreshed = await call('GET', 'tickets/t1/review/v1')
  expect(refreshed.body.fingerprint).not.toBe(first.body.fingerprint)
  expect(await approve(refreshed.body.fingerprint)).toEqual({ status: 200, body: { reviewed: true } })
  expect(read).toHaveBeenCalledTimes(4)
  expect(engine.reviewTicketFromPanel.mock.calls).toEqual(state === 'open' ? [['t1', 'approve', undefined, 'v1', refreshed.body.fingerprint]] : [])
  expect(engine.approveClosedReport.mock.calls).toEqual(state === 'closed' ? [['t1', 'v1', undefined, refreshed.body.fingerprint]] : [])
})

it('rejects stale remote review decisions and allows rejection of the current report without contacting the forge', async () => {
  const { call, ticket, store, read, engine } = remoteReview()
  ticket.assignments[0]!.report!.version = 'v2'
  store.tickets.save(ticket)
  const stale = { status: 400, body: { code: 'reviewVersionStale' } }
  expect(await call('GET', 'tickets/t1/review/v1')).toMatchObject(stale)
  for (const decision of ['approve', 'reject']) {
    expect(await call('POST', 'tickets/t1/review', { decision, reportVersion: 'v1', note: 'Fix lint' })).toMatchObject(stale)
  }
  expect(await call('POST', 'tickets/t1/review', { decision: 'reject', reportVersion: 'v2', note: 'Fix lint' }))
    .toEqual({ status: 200, body: { reviewed: true } })
  expect(read).not.toHaveBeenCalled()
  expect(engine.reviewTicketFromPanel.mock.calls).toEqual([['t1', 'reject', 'Fix lint', 'v2', undefined]])
})

it('never turns an open-ticket approval into recovery of a report closed during verification', async () => {
  const { call, ticket, store, read, engine, pull } = remoteReview()
  const { body } = await call('GET', 'tickets/t1/review/v1')
  read.mockImplementationOnce(async () => {
    ticket.ended = { by: 'executor', outcome: 'merged', at: ticket.updatedAt }
    store.tickets.save(ticket)
    return pull
  })
  expect(await call('POST', 'tickets/t1/review', { decision: 'approve', reportVersion: 'v1', fingerprint: body.fingerprint }))
    .toMatchObject({ status: 400, body: { code: 'reviewVersionStale' } })
  expect(engine.reviewTicketFromPanel).not.toHaveBeenCalled()
  expect(engine.approveClosedReport).not.toHaveBeenCalled()
})

it('keeps unversioned remote PRs returnable for correction without allowing approval', async () => {
  const { call, ticket, store, read, engine } = remoteReview()
  delete ticket.assignments[0]!.report!.version
  store.tickets.save(ticket)
  expect(await call('POST', 'tickets/t1/review', { decision: 'approve', fingerprint: 'legacy' }))
    .toMatchObject({ status: 400, body: { code: 'reviewEvidenceRequired' } })
  expect(await call('POST', 'tickets/t1/review', { decision: 'reject', note: 'Resubmit' })).toMatchObject({ status: 200 })
  expect(engine.reviewTicketFromPanel.mock.calls).toEqual([['t1', 'reject', 'Resubmit', undefined, undefined]])
  expect(read).not.toHaveBeenCalled()
})

it('versions skill environment saves, masks renamed secrets and rejects stale or competing HTTP requests with 409', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'skill-env-http-'))
  const file = join(directory, 'credentials', 'skill-env.json')
  try {
    const call = serve({ machine: { skillEnvFile: file }, configured: () => false })
    const initial = await call('GET', 'skill-env')
    expect(initial).toMatchObject({ status: 200, body: { skills: {}, execution: [], revision: expect.any(String) } })
    expect(await call('PUT', 'skill-env', { skills: {} })).toMatchObject({ status: 400 })
    const saved = await call('PUT', 'skill-env', { baseRevision: initial.body.revision, skills: {
      demo: [{ key: 'OLD_TOKEN', type: 'secret', value: 'http-fake-secret' }],
    } })
    expect(saved).toMatchObject({ status: 200, body: { skills: { demo: [{ key: 'OLD_TOKEN', configured: true }] } } })
    expect(JSON.stringify(saved.body)).not.toContain('http-fake-secret')
    expect(saved.body.revision).not.toBe(initial.body.revision)
    expect(await call('PUT', 'skill-env', { baseRevision: initial.body.revision, skills: {} })).toMatchObject({ status: 409 })
    expect(await call('PUT', 'skill-env', { baseRevision: saved.body.revision, skills: {
      demo: [{ key: 'NEW_TOKEN', previousKey: 'UNKNOWN_TOKEN', type: 'secret', keepSecret: true }],
    } })).toMatchObject({ status: 409 })
    const renamed = await call('PUT', 'skill-env', { baseRevision: saved.body.revision, skills: {
      demo: [{ key: 'NEW_TOKEN', previousKey: 'OLD_TOKEN', type: 'secret', keepSecret: true }],
    } })
    expect(renamed).toMatchObject({ status: 200, body: { skills: { demo: [{ key: 'NEW_TOKEN', configured: true }] } } })
    expect(JSON.stringify(renamed.body)).not.toContain('http-fake-secret')
    expect(JSON.parse(readFileSync(file, 'utf8')).skills.demo[0]).toMatchObject({ key: 'NEW_TOKEN', value: 'http-fake-secret' })
    const competing = await Promise.all(['east', 'west'].map(value => call('PUT', 'skill-env', {
      baseRevision: renamed.body.revision, skills: { demo: [{ key: 'REGION', type: 'text', value }] },
    })))
    expect(competing.map(result => result.status).sort()).toEqual([200, 409])
  } finally {
    const target = relative(tmpdir(), directory)
    if (!target || target.startsWith('..') || isAbsolute(target)) throw new Error('Unexpected temporary fixture path')
    rmSync(directory, { recursive: true, force: true })
  }
})
