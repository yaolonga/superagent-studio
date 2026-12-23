// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import type { WorkspaceSessionItem } from '../src/client/api.ts'
import { all, at, click, mount, remount, text, usePanel } from './fixtures/panel.tsx'
import { refuse, server } from './fixtures/panel-server.ts'

usePanel()
const createdAt = '2026-12-11T09:55:44Z'
const remote = { kind: 'hosted-agent', providerId: 'codex', placement: 'remote' } as const
const directory = 'D:\\work-by-owner\\new-attempt'
const current: WorkspaceSessionItem = {
  id: 'a12', kind: 'hosted-attempt', assignmentId: 'assignment-12', attemptNumber: 12, createdAt,
  state: 'terminal', nativeThreadId: 'thread-12', location: { executor: remote, nodeId: 'node-12', directory },
}
const stopped: WorkspaceSessionItem = {
  ...current, id: 'a11', assignmentId: 'assignment-11', attemptNumber: 11, nativeThreadId: 'thread-11',
  location: { executor: remote, nodeId: 'node-11', directory: '' },
  hostStop: 'confirmed', exitReason: 'Cancelled all active workers',
}

function workspaces(...sessions: WorkspaceSessionItem[]) {
  server.workspaces = { categories: [], items: [{
    ticketId: 't1', ticketTitle: '测试远端目录', worktreeName: 'test', updatedAt: createdAt,
    executor: remote, nodeId: 'node-12', directory, sessions, state: 'ended', stage: 'ended',
    ended: { at: '2026-12-15T09:07:42Z', by: 'executor', outcome: 'merged' },
  }] }
  at({ page: 'workspaces' })
}

it('isolates the selected attempt, hides confirmed shutdown noise and keeps the owner error in expandable details', async () => {
  workspaces(current, stopped)
  const diagnostic = 'OWNERSHIP_NOT_FOUND: No persisted execution ownership exists for this request'
  server.transcriptPages = (_id, query) => query.attemptId === stopped.id
    ? refuse(403, diagnostic, { executionCode: 'OWNERSHIP_NOT_FOUND' })
    : { entries: [{ id: 'm12', role: 'assistant', at: createdAt, text: '来自新轮次的消息' }] }
  await mount()
  expect(text()).toContain(directory)
  expect(text()).toContain('来自新轮次的消息')
  await click(all('.dt-ws-sessions-toggle')[0]!)
  await click(all('.dt-ws-session')[1]!)
  expect(text()).toContain('node-11')
  expect(text()).toContain(zh.workspaceDirectoryUnknown)
  expect(text()).toContain(zh.workspaceOwnerMissing)
  expect(text()).not.toContain('node-12')
  expect(text()).not.toContain(directory)
  expect(text()).not.toContain('来自新轮次的消息')
  expect(text()).not.toContain('OWNERSHIP_NOT_FOUND')
  expect(text()).not.toContain(zh.executionTranscriptEmpty)
  expect(all('.dt-ws-detail .dt-count, .dt-ws-detail .dt-banner, .dt-ws-detail .dt-error')).toHaveLength(0)
  expect(all(`button[aria-label="${zh.workspaceCopyPath}"]`)).toHaveLength(0)
  await click(zh.workspaceReadDetails)
  expect(text()).toContain(diagnostic)
  await click(all('.dt-ws-session')[0]!)
  expect(text()).toContain(directory)
  expect(text()).not.toContain(diagnostic)
})

it('keeps the real main Session as the parent entry and preserves the selected Attempt in the workspace route', async () => {
  workspaces(current, stopped)
  server.transcriptPages = (_ticketId, query) => ({
    total: 1,
    entries: [{ id: `message-${query.attemptId ?? 'latest'}`, role: 'assistant', at: createdAt, text: '执行记录' }],
  })
  await mount()

  expect(text()).toContain(zh.workspaceMainSessionTitle)
  expect(text()).toContain(zh.workspaceAgentWorkspaces)
  await click(zh.openMaster)
  expect(server.opened).toEqual(['master'])

  await click(all('.dt-ws-sessions-toggle')[0]!)
  await click(all('.dt-ws-session')[1]!)
  const stored = JSON.parse(sessionStorage.getItem('dsh-superagent/route') ?? '{}') as { route?: unknown }
  expect(stored.route).toEqual({ page: 'workspaces', id: 't1', query: { attempt: stopped.id } })
  expect(server.requests.filter(request => request.path.includes('/transcript')).at(-1)?.path)
    .toBe(`tickets/t1/transcript?attemptId=${stopped.id}`)
})

it('does not silently replace a bookmarked workspace or attempt with a different execution transcript', async () => {
  workspaces(current, stopped)
  server.transcriptPages = () => ({ entries: [{ id: 'wrong', role: 'assistant', at: createdAt, text: '不应显示的记录' }] })

  at({ page: 'workspaces', id: 'removed-ticket' })
  await mount()
  expect(text()).toContain(zh.workspaceTicketMissing)
  expect(text()).not.toContain('不应显示的记录')
  expect(server.requests.filter(request => request.path.includes('/transcript'))).toHaveLength(0)

  at({ page: 'workspaces', id: 't1', query: { attempt: 'removed-attempt' } })
  await remount()
  expect(text()).toContain(zh.workspaceAttemptMissing)
  expect(text()).not.toContain('不应显示的记录')
  expect(server.requests.filter(request => request.path.includes('/transcript'))).toHaveLength(0)
})

it('keeps unconfirmed stops visible and reloads only the selected transcript after a node reconnects', async () => {
  workspaces({ ...stopped, hostStop: 'unconfirmed' })
  server.transcriptPages = () => refuse(503, 'The node is offline', { executionCode: 'NODE_UNAVAILABLE' })
  await mount()
  expect(text()).toContain(zh.workspaceStopUnconfirmed)
  expect(text()).toContain(zh.workspaceNodeOffline)
  expect(text()).not.toContain(stopped.exitReason)
  server.transcriptPages = () => ({ total: 0, entries: [] })
  await click(zh.workspaceReloadTranscript)
  expect(text()).toContain(zh.executionTranscriptEmpty)
  expect(all('.dt-ws-detail .dt-count')[0]?.textContent).toBe('0')
  expect(text()).not.toContain(zh.workspaceNodeOffline)
  expect(server.requests.filter(r => r.path.includes('/transcript')).map(r => r.path))
    .toEqual(['tickets/t1/transcript?attemptId=a11', 'tickets/t1/transcript?attemptId=a11'])
  expect(server.requests.every(r => r.method === 'GET')).toBe(true)
})

it('hides confirmed host cleanup for completed tickets but retains failures and unfinished ticket stop notices', async () => {
  workspaces({ ...current, hostStop: 'confirmed', exitReason: 'SuperAgent Studio stopped' })
  server.transcriptPages = () => ({ entries: [] })
  await mount()
  expect(text()).not.toContain('SuperAgent Studio stopped')
  expect(all('.dt-ws-detail .dt-banner')).toHaveLength(0)

  workspaces({ ...current, exitReason: 'Process exited with code 1' })
  await remount()
  expect(text()).toContain('Process exited with code 1')

  workspaces({ ...current, hostStop: 'confirmed', exitReason: 'AgentHost stopped' })
  const item = server.workspaces!.items[0]!
  item.state = 'open'
  delete item.ended
  await remount()
  expect(text()).toContain(zh.workspaceHostStopped)
  expect(text()).not.toContain('AgentHost stopped')
})
