import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'
import { ExecutionLedgerStore } from '../src/execution/application/ledger.ts'
import type { AttemptObservation, AttemptRef, ExecutionTarget, StartSpec } from '../src/execution/contracts/hosted.ts'
import type { AgentHostWorkspace } from '../src/execution/remote/management/workspaces.ts'
import { cliCapabilities } from './fixtures/provider-probe.ts'
import { writeAgentHostConfig } from '../src/execution/remote/management/config.ts'
import { startAgentHostWeb } from '../src/execution/remote/management/web.ts'

const directories: string[] = []
const servers: Array<ReturnType<typeof startAgentHostWeb>> = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()))
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it('shows actual local workspaces and correlates them with the read-only execution ledger', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'agent-host-workspaces-'))
  directories.push(temp)
  const stateDir = join(temp, 'state')
  const workspace = join(stateDir, 'work-by-owner', 'owner-key', 'ticket-key', 'repository')
  const unverified = join(stateDir, 'work-by-owner', 'unknown-owner', 'ticket-key-2', 'repository-2')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(unverified, { recursive: true })

  const db = new DatabaseSync(join(stateDir, 'agent-host.sqlite'))
  try {
    const ledger = new ExecutionLedgerStore(db)
    const target: ExecutionTarget = { id: 'target-codex', placement: 'remote', nodeId: 'node-1',
      providerId: 'codex', runtimeId: 'codex-main', configRevision: '1' }
    const scope = { controllerId: 'controller-a', profileId: 'profile-a', nodeId: 'node-1',
      ticketId: 'ticket-17', assignmentId: 'assignment-3' }
    const ref: AttemptRef = { scope, runId: 'run-1', attemptId: 'attempt-1', attemptNumber: 1, fence: 1 }
    const createdAt = '2026-12-17T00:00:00.000Z'
    const spec: StartSpec = {
      target, effectiveConfigDigest: 'config-digest',
      workspace: { nodeId: 'node-1', workspaceId: 'repository', directory: workspace,
        repository: { providerId: 'github', site: 'github.com', repository: 'org/project' }, branch: 'main', verifiedAt: createdAt },
      brief: { title: 'Update API', assignment: 'Update API', acceptanceCriteria: [], skills: [],
        mandate: { digest: 'mandate', policyVersion: '1', strength: 'explicit', scope: 'repository' },
        prompt: { revision: '1', digest: 'prompt', content: [] } },
      requirements: { inputMode: 'next-turn', resume: 'none', requireConsumedEvidence: false,
        requireImages: false, requireOwnedCancellation: true, allowInternalSubagents: false },
      negotiated: cliCapabilities('codex')!, tools: { bindingId: 'tools', toolNames: [], schemaRevision: '1' },
      budget: { maxTurnMs: 60_000 }, continuity: { kind: 'new', conversationKey: 'attempt-1' },
    }
    ledger.saveRun({ runId: ref.runId, scope, target, createdAt, configDigest: 'config-digest' })
    const observation: AttemptObservation = { ref, nodeIncarnation: 'inc-1', state: 'running', lastEventSeq: 0, ownedWork: 'active', workspaceDirectory: workspace }
    ledger.saveAttempt({ ...ref, nodeIncarnation: 'inc-1', createdAt, adapterVersion: '1', observation }, spec)
  } finally { db.close() }

  const configPath = join(temp, 'agent-host.config.json')
  writeAgentHostConfig({ stateDir, servers: [] }, configPath)
  const server = startAgentHostWeb(configPath, { host: '127.0.0.1', port: 0 })
  servers.push(server)
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test endpoint')
  const response = await fetch(`http://127.0.0.1:${address.port}/api/workspaces`)
  const payload = await response.json() as { ledgerAvailable?: boolean; workspaces?: AgentHostWorkspace[]; error?: string }
  expect(response.status, JSON.stringify(payload)).toBe(200)
  const result = payload as { ledgerAvailable: boolean; workspaces: AgentHostWorkspace[] }
  expect(result.ledgerAvailable).toBe(true)
  expect(result.workspaces).toHaveLength(2)
  expect(result.workspaces.find(item => item.ticketId === 'ticket-17')).toMatchObject({
    exists: true, ownership: 'ledger', state: 'running', currentAttempt: true,
    providerId: 'codex', repository: { name: 'github · org/project' },
  })
  expect(result.workspaces.find(item => item.directory === unverified)).toMatchObject({
    exists: true, ownership: 'unverified', state: 'unknown',
  })

  const pageUrl = `http://127.0.0.1:${address.port}/`
  const page = await (await fetch(pageUrl)).text()
  const dom = new JSDOM(page, {
    url: pageUrl, runScripts: 'dangerously',
    beforeParse(window) {
      window.fetch = async path => {
        const route = new URL(String(path), pageUrl).pathname
        const data = route === '/api/workspaces' ? result
          : route === '/api/providers' ? { providers: [] }
            : route === '/api/config' ? { stateDir, nodeId: 'node-1', servers: [], serversEnabled: false }
              : route === '/api/status' ? { state: 'stopped', running: false, pid: null }
                : route === '/api/addresses' ? [] : {}
        return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } })
      }
    },
  })
  try {
    const { document } = dom.window
    document.querySelector<HTMLButtonElement>('[data-nav="workspaces"]')!.click()
    await vi.waitFor(() => expect(document.querySelectorAll('.workspace-card')).toHaveLength(2))
    expect(document.querySelector<HTMLElement>('[data-panel="workspaces"]')?.hidden).toBe(false)
    expect(document.querySelector('.workspace-card')?.textContent).toContain('ticket-17')
    document.querySelector<HTMLButtonElement>('[data-workspace-filter="review"]')!.click()
    expect(document.querySelectorAll('.workspace-card')).toHaveLength(1)
    expect(document.querySelector('.workspace-card')?.textContent).toContain('归属待核验')
  } finally { dom.window.close() }
})
