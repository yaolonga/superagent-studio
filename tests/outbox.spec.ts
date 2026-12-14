/** Outbox delivery when processing is paused or a Source kind registers late. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { OutboundMessage } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import type { SourceKind } from '../src/sources/kind.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
async function at(ms: number) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms })
  try { await h.runtime.pump(); await h.runtime.sendReplies() } finally { vi.useRealTimers() }
}

it('holds every message while processing is paused, and sends it once processing resumes', async () => {
  const lark = vi.mocked(Commands.prototype.lark)
  await h.runtime.settings.pause(true, 'panel')
  lark.mockClear()
  h.runtime.outbox.send({ id: 'held', channel: feishu('1', 'x').channel!, text: '已合并。', kind: 'notice' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('held'), lark.mock.calls.length]).toEqual(['pending', 0])
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.sendReplies()
  expect(h.runtime.outbox.status('held')).toBe('sent')
  expect(JSON.stringify(lark.mock.calls)).toContain('已合并。')
})

it('keeps a message for a Source that is not installed waiting, and sends it once the Source\'s kind registers', async () => {
  const sent: OutboundMessage[] = []
  const probe: SourceKind<Record<string, never>> = { kind: 'probe', title: { zh: '探针', en: 'Probe' }, description: { zh: '', en: '' }, health: [],
    schema: z.object({}).strict(), fields: [],
    channel: { send: async (_host, message) => { sent.push(message); return 'sent' }, link: () => ({ url: '', label: { zh: '探针', en: 'Probe' } }) } }
  h.runtime.outbox.send({ id: 'waiting', channel: { source: 'probe', thread: 'probe:1', address: {} }, text: 'Done', kind: 'reply' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('waiting'), h.runtime.health.reply?.state]).toEqual(['pending', 'ready'])
  h.runtime.sources.register(probe)
  // A message whose Source was not installed is tried again after 5 seconds.
  await at(5000)
  expect([h.runtime.outbox.status('waiting'), sent.map(message => message.id)]).toEqual(['sent', ['waiting']])
})


it('drops a queued text reply if a newer report overtakes it before delivery', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.runtime.engine.bindThread(ticket.id, { source: 'github', id: '42' }, true)
  await h.runtime.settings.pause(true, 'panel')
  const send = vi.mocked(Commands.prototype.lark)
  send.mockClear()
  const submit = () => {
    const ready = h.runtime.engine.report(ticket.id, { state: 'ready', summary: 'Fixed.' })
    const reportVersion = ready.assignments.at(-1)!.report!.version
    return h.runtime.engine.reply({ purpose: 'result', ticketId: ticket.id, text: 'Fixed.', reportVersion })
  }
  const old = submit(), current = submit()
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.sendReplies()
  expect(h.runtime.store.receipts.get(old.id)).toMatchObject({ status: 'dropped', dropped: { reason: 'reportSuperseded' } })
  expect(h.runtime.store.receipts.get(current.id)).toMatchObject({ status: 'sent', localMarkdown: true })
  expect(send.mock.calls.filter(([args]) => args.includes('Fixed.'))).toHaveLength(1)
})

it('retries only the failed report attachment after the body and another attachment went out', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const ready = h.runtime.engine.report(ticket.id, { state: 'ready', summary: 'Done', artifactIds: ['first', 'second'] })
  const reportVersion = ready.assignments.at(-1)!.report!.version!
  const text = vi.fn(async () => 'sent' as const)
  const media = vi.fn(async () => ({ state: 'sent' as const, externalId: 'external-id' }))
  media.mockResolvedValueOnce({ state: 'sent', externalId: 'first-external' })
  media.mockRejectedValueOnce(new Error('Temporary attachment failure'))
  const published = vi.spyOn(h.runtime.artifacts, 'published').mockImplementation(id => ({
    artifactId: id, key: id, fileName: `${id}.png`, sha256: '', size: 1, path: '/fake',
    ref: { runId: 'r', attemptId: 'a', fence: 1, attemptNumber: 1, scope: { profileId: 'test', ticketId: ticket.id, assignmentId: 'assignment' } },
  }))
  try {
    h.runtime.sources.register({ kind: 'proof', title: { zh: '证据', en: 'Proof' }, description: { zh: '', en: '' }, health: [],
      schema: z.object({}).strict(), fields: [], channel: {
        send: text, sendArtifact: media, link: () => ({ url: '', label: { zh: '', en: '' } }),
      } })
    const channel = { source: 'proof', thread: 'proof:1', address: {} }
    h.runtime.outbox.send({ id: 'body', ticketId: ticket.id, channel, text: 'Done', kind: 'reply', reportVersion })
    for (const id of ['first', 'second']) h.runtime.outbox.send({ id, ticketId: ticket.id, channel, text: '', kind: 'reply',
      artifact: { id, parentId: 'body', reportVersion } })
    await h.runtime.sendReplies()
    expect(h.runtime.store.receipts.get('first')).toMatchObject({ status: 'sent', externalId: 'first-external' })
    expect(h.runtime.store.receipts.get('second')?.status).toBe('pending')
    expect(h.runtime.outbox.retryArtifact('other', 'second')).toBe(false)
    expect(h.runtime.outbox.retryArtifact(ticket.id, 'first')).toBe(false)
    expect(h.runtime.outbox.retryArtifact(ticket.id, 'second')).toBe(true)
    await h.runtime.sendReplies()
    expect(h.runtime.store.receipts.get('second')).toMatchObject({ status: 'sent', externalId: 'external-id' })
    expect(text).toHaveBeenCalledTimes(1)
    expect(media).toHaveBeenCalledTimes(3)
  } finally { published.mockRestore() }
})
