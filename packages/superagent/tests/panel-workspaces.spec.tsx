// @vitest-environment jsdom
import { act } from 'react'
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import type { WorkspaceSessionItem } from '../src/client/api.ts'
import { all, at, click, mount, remount, settle, text, usePanel } from './fixtures/panel.tsx'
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

it('pages through history, requests sessions on expand, and preserves the exact selection when collapsed', async () => {
  workspaces(current, stopped)
  const item = server.workspaces!.items[0]!
  server.workspacePages = query => {
    const offset = Number(query.offset ?? 0)
    const sessions = query.expanded || query.attemptId === stopped.id ? [current, stopped] : [current]
    return { items: [{ ...item, ticketTitle: offset ? '历史工单' : '当前工单', sessions, sessionCount: 2 }],
      categories: [{ ...remote, key: 'hosted-agent:remote:codex', count: 21 }], limit: 20, offset, total: 21 }
  }
  server.transcriptPages = (_ticketId, query) => ({ entries: [{ role: 'assistant', at: createdAt, id: 'entry', text: query.attemptId ?? '' }] })
  await mount()
  expect(text()).toContain('当前工单')
  expect(text()).toContain('全部 (21)')
  await click('下一页')
  expect(text()).toContain('历史工单')
  expect(text()).not.toContain('当前工单')
  expect(server.requests.some(r => r.path === 'workspaces?offset=20')).toBe(true)
  await click(all('.dt-ws-sessions-toggle')[0]!)
  expect(server.requests.some(r => r.path === 'workspaces?offset=20&expanded=t1')).toBe(true)
  expect(all('.dt-ws-session')).toHaveLength(2)
  await click(all('.dt-ws-session')[1]!)
  await click(all('.dt-ws-sessions-toggle')[0]!)
  expect(all('.dt-ws-session')).toHaveLength(0)
  expect(server.requests.some(r => r.path === 'workspaces?offset=20&ticketId=t1&attemptId=a11')).toBe(true)
  expect(text()).toContain('node-11')
  await click('上一页')
  expect(text()).toContain('当前工单')
  expect(text()).not.toContain('node-11')
})

it('keeps a contiguous history as the live window moves, invalidating the whole view on denial', async () => {
  workspaces(current)
  const message = (id: string, role: 'assistant' | 'user' = 'assistant') => ({
    id, role, at: createdAt, turnId: 'same', text: 'entry-' + id,
  })
  const refresh = async () => {
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await settle()
  }
  server.transcriptPages = (_, query) => query.cursor
    ? { total: 5, entries: [message('actual', 'user'), message('two')], hasEarlier: true, nextCursor: 'before:1' }
    : { total: 5, entries: [message('user-a12-same', 'user'), message('three'), message('four')], nextCursor: 'before:3' }
  await mount()
  await click(zh.workspaceLoadEarlier)
  server.transcriptPages = () => ({ total: 6, entries: [message('four'), message('five')], nextCursor: 'before:4' })
  await refresh()
  expect(text()).not.toContain('entry-user-a12-same')
  for (const id of ['actual', 'two', 'three', 'four', 'five']) expect(text().split('entry-' + id)).toHaveLength(2)
  server.transcriptPages = () => refuse(403, 'denied', { executionCode: 'OWNERSHIP_NOT_FOUND' })
  await click(zh.workspaceLoadEarlier)
  expect(text()).toContain(zh.workspaceOwnerMissing)
  expect(text()).not.toContain('entry-')
  server.transcriptPages = () => ({ total: 1, entries: [message('allowed')] })
  await refresh()
  expect(text()).toContain('entry-allowed')
  expect(text()).not.toContain('entry-actual')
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
