/** Outbox delivery when processing is paused or a Source kind registers late. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { ticketCard } from '../src/app/cards.ts'
import { key, type OutboundMessage } from '@superagent-studio/core'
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
  expect(h.runtime.store.receipts.get(current.id)).toMatchObject({ status: 'sent', localMarkdown: true, expectedArtifactIds: [] })
  expect(send.mock.calls.filter(([args]) => args.includes('Fixed.'))).toHaveLength(1)
  expect(await h.api('GET', `tickets/${ticket.id}`)).toMatchObject({ status: 200,
    body: { reportDelivery: { body: { id: current.id, status: 'sent' }, artifactIds: [] }, artifactDeliveries: [] } })
})

async function queuedResult() {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const { engine, store } = h.runtime
  const pr = { source: 'github', id: '42' }
  engine.bindThread(ticket.id, pr, true)
  await h.runtime.settings.pause(true, 'panel')
  const ready = engine.report(ticket.id, { state: 'ready', summary: '旧版本', artifactIds: ['screen'] })
  const reportVersion = ready.assignments.at(-1)!.report!.version!
  engine.reviewTicket(ticket.id, 'approve', undefined, reportVersion)
  const body = engine.reply({ purpose: 'result', ticketId: ticket.id, text: '旧版本', reportVersion }).id
  const attachment = key('artifact-reply', body, 'screen')
  expect(store.receipts.get(body)?.expectedArtifactIds).toEqual(['screen'])
  const message = feishu('2', '需要追加一点内容', { mentions: [], root_id: 'om_1' })
  const add = (read = true) => {
    engine.receive(message)
    const assignmentId = ticket.assignments.at(-1)!.id
    const inputId = store.tickets.get(ticket.id)!.inputs.at(-1)!.id
    engine.inputsDelivered(ticket.id, assignmentId, [inputId])
    if (read) engine.inputsRead(ticket.id, [inputId])
    return assignmentId
  }
  const resume = async () => { await h.runtime.settings.pause(false, 'panel'); await h.runtime.pump(); await h.runtime.sendReplies() }
  const receipts = () => [body, attachment].map(id => store.receipts.get(id))
  const idle = () => engine.report(ticket.id, { state: 'waiting', idle: true, summary: '等待下一轮' })
  return { ticket, body, attachment, reportVersion, pr, message, add, idle, resume, receipts }
}

it('matches only the current result and expected artifacts, even when published files are missing', async () => {
  const { ticket, body, attachment, reportVersion } = await queuedResult()
  const { store } = h.runtime
  const channel = store.receipts.get(body)!.channel
  const message = { ticketId: ticket.id, channel, kind: 'reply' as const, text: '' }
  const artifact = { id: 'screen', parentId: body, reportVersion }
  store.receipts.add({ ...message, id: 'old', artifact: { ...artifact, reportVersion: 'old' } })
  store.receipts.add({ ...message, id: 'foreign', ticketId: 'other', artifact })
  store.receipts.add({ ...message, id: 'extra', artifact: { ...artifact, id: 'other' } })
  store.receipts.add({ ...message, id: 'wrong-parent', artifact: { ...artifact, parentId: 'other' } })
  store.receipts.add({ ...message, id: 'wrong-channel', artifact, channel: { ...channel, thread: 'other' } })
  const page = () => h.api('GET', `tickets/${ticket.id}`)
  expect(await page()).toMatchObject({ status: 200, body: {
    artifacts: [], reportDelivery: { version: reportVersion, body: { id: body, source: 'feishu', status: 'pending' }, artifactIds: ['screen'] },
    artifactDeliveries: [{ id: attachment, artifactId: 'screen', status: 'pending' }],
  } })
  const current = store.tickets.get(ticket.id)!
  current.assignments.at(-1)!.report!.answerTo = 'follow-up'
  store.tickets.save(current)
  store.receipts.withdraw(body)
  const answer = { ...message, id: key('report-answer', ticket.id, reportVersion, 'follow-up'), reportVersion }
  store.receipts.add(answer)
  store.receipts.settle(answer, 'sent')
  expect((await page()).body.reportDelivery).toEqual({ version: reportVersion, artifactIds: ['screen'] })
  current.assignments.push({ id: 'new', state: 'pending', createdAt: current.updatedAt })
  store.tickets.save(current)
  const next = await page()
  expect(next).toMatchObject({ status: 200, body: { artifactDeliveries: [] } })
  expect(next.body).not.toHaveProperty('reportDelivery')
})

it('persists an unconfirmed send, warns once without the text and holds back its attachment', async () => {
  const { resume, body, attachment, ticket } = await queuedResult()
  const relay = vi.spyOn(h.runtime.sessions, 'relay')
  const text = vi.spyOn(h.runtime.sources, 'send').mockResolvedValue('unknown')
  const media = vi.spyOn(h.runtime.sources, 'sendArtifact')
  await resume()
  await at(6000)
  expect(h.runtime.store.receipts.get(body)).toMatchObject({ status: 'dropped', dropped: { reason: 'messageDeliveryUnknown' } })
  expect(h.runtime.outbox.status(attachment)).toBe('dropped')
  expect(await h.api('GET', `tickets/${ticket.id}`)).toMatchObject({ body: {
    reportDelivery: { body: { status: 'dropped', reason: 'messageDeliveryUnknown' } },
    artifactDeliveries: [{ id: attachment, status: 'dropped', retryable: false }],
  } })
  expect(text.mock.calls.filter(([receipt]) => receipt.id === body)).toHaveLength(1)
  expect(media).not.toHaveBeenCalled()
  const notices = relay.mock.calls.filter(([id]) => id === `delivery-check:${body}`)
  expect(notices).toHaveLength(1)
  expect(notices[0]![1]).not.toContain('旧版本')
})

it('rejects a stale screenshot if a newer report arrived during file verification', async () => {
  const { resume, ticket, attachment } = await queuedResult()
  vi.spyOn(h.runtime.artifacts, 'verified').mockImplementation(async () => {
    h.runtime.engine.report(ticket.id, { state: 'ready', summary: '替换版本' })
    return undefined
  })
  const media = vi.spyOn(h.runtime.sources, 'sendArtifact')
  await resume()
  expect(h.runtime.store.receipts.get(attachment)?.dropped?.reason).toBe('reportSuperseded')
  expect(media).not.toHaveBeenCalled()
})

it.each(['ready', 'waiting'])('holds the approved result without blocking a new acknowledgement while %s', async state => {
  const { ticket, message, add, idle, resume, receipts } = await queuedResult()
  add()
  if (state === 'waiting') idle()
  await resume()
  expect(receipts().map(item => item?.status)).toEqual(['pending', 'pending'])
  const ack = h.runtime.engine.reply({ purpose: 'acknowledgement', ticketId: ticket.id, triggerId: message.id, text: '正在处理补充要求' })
  await h.runtime.sendReplies()
  expect(h.runtime.outbox.status(ack.id)).toBe('sent')
  expect(ticketCard(h.runtime.store.tickets.get(ticket.id)!)).toMatchObject({ report_needs_update: 'superseded' })
  expect(await h.api('GET', `tickets/${ticket.id}`)).toMatchObject({ status: 200, body: { reportNeedsUpdate: 'superseded' } })
  await at(6000)
  for (const item of receipts()) expect(item).toMatchObject({ status: 'dropped', dropped: { reason: 'reportSuperseded' } })
})

it('keeps an already sent body and drops only the pending attachment after the worker submits a replacement', async () => {
  const { ticket, message, body, attachment, add, resume } = await queuedResult()
  const { engine, store } = h.runtime
  store.receipts.settle(store.receipts.get(body)!, 'sent')
  add()
  await resume()
  expect(h.runtime.outbox.status(attachment)).toBe('pending')
  engine.report(ticket.id, { state: 'ready', summary: '新版本', processedTriggerIds: [message.id] })
  await at(6000)
  expect(h.runtime.outbox.status(body)).toBe('sent')
  expect(store.receipts.get(attachment)).toMatchObject({ status: 'dropped', dropped: { reason: 'reportSuperseded' } })
})

it.each(['stop', 'merge', 'merge-while-idle', 'resume'] as const)('does not deliver obsolete queued receipts on %s', async action => {
  const { ticket, pr, add, idle, resume, receipts } = await queuedResult()
  const { engine, store } = h.runtime
  if (action !== 'resume') add(action === 'stop')
  if (action === 'merge-while-idle') idle()
  if (action === 'stop') engine.stopTicket(ticket.id)
  else engine.threadClosed(pr, 'merged', new Date(Date.now() + 1000).toISOString())
  if (action === 'resume') engine.receive(feishu('3', '重新处理', { mentions: [], root_id: 'om_1' }))
  await resume()
  if (action === 'resume') {
    expect(store.tickets.get(ticket.id)?.assignments).toHaveLength(2)
    // The first delivery attempt can see the paused ticket before the resumed assignment is started.
    await at(6000)
  }
  if (action === 'merge' || action === 'merge-while-idle') {
    expect(store.tickets.get(ticket.id)).toMatchObject({ ended: { outcome: 'merged' }, inputs: [{ disposition: 'released' }] })
    expect(ticketCard(store.tickets.get(ticket.id)!)).toMatchObject({ state: 'merged', report_needs_update: 'superseded' })
    expect(await h.api('GET', `tickets/${ticket.id}`)).toMatchObject({ status: 200, body: { reportNeedsUpdate: 'superseded' } })
  }
  for (const item of receipts()) expect(item).toMatchObject({ status: 'dropped', dropped: { reason: 'reportSuperseded' } })
})

it.each(['ready', 'waiting'])('resumes an approved result after an explicit unrelated decision while %s', async state => {
  const { ticket, message, add, idle, resume, receipts, reportVersion } = await queuedResult()
  const assignment = add()
  vi.spyOn(h.runtime.artifacts, 'verified').mockImplementation(async id => ({
    artifactId: id, key: id, fileName: 'screen.png', sha256: '', size: 1, path: '/fake',
    ref: { runId: 'r', attemptId: 'a', fence: 1, attemptNumber: 1, scope: { profileId: 'test', ticketId: ticket.id, assignmentId: assignment } },
  }))
  const media = vi.spyOn(h.runtime.sources, 'sendArtifact').mockResolvedValue({ state: 'sent', externalId: 'screen-1' })
  if (state === 'waiting') idle()
  await resume()
  expect(receipts().map(r => r?.status)).toEqual(['pending', 'pending'])
  const latest = () => h.runtime.store.tickets.get(ticket.id)!
  const page = () => h.api('GET', `tickets/${ticket.id}`)
  expect(ticketCard(latest())).toMatchObject({ report_needs_update: 'pending' })
  expect(await page()).toMatchObject({ status: 200, body: { reportNeedsUpdate: 'pending',
    assignments: [{ report: { state } }], artifactDeliveries: [{ retryable: false }] } })
  h.runtime.engine.unaffected(ticket.id, assignment, message.id, '仅是致谢')
  expect(ticketCard(latest())).not.toHaveProperty('report_needs_update')
  const released = await page()
  expect(released).toMatchObject({ status: 200, body: { reportVersion, review: { state: 'approved', reportVersion } } })
  expect(released.body).not.toHaveProperty('reportNeedsUpdate')
  await at(6000)
  expect(receipts().map(item => item?.status)).toEqual(['sent', 'sent'])
  expect(media).toHaveBeenCalledTimes(1)
})

it('retries only the failed report attachment after the body and another attachment went out', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const ready = h.runtime.engine.report(ticket.id, { state: 'ready', summary: 'Done', artifactIds: ['first', 'second'] })
  const reportVersion = ready.assignments.at(-1)!.report!.version!
  const text = vi.fn(async () => 'sent' as const)
  const media = vi.fn(async () => ({ state: 'sent' as const, externalId: 'external-id' }))
  media.mockResolvedValueOnce({ state: 'sent', externalId: 'first-external' })
  media.mockRejectedValueOnce(new Error('Temporary attachment failure'))
  const published = vi.spyOn(h.runtime.artifacts, 'verified').mockImplementation(async id => ({
    artifactId: id, key: id, fileName: `${id}.png`, sha256: '', size: 1, path: '/fake',
    ref: { runId: 'r', attemptId: 'a', fence: 1, attemptNumber: 1, scope: { profileId: 'test', ticketId: ticket.id, assignmentId: ready.assignments.at(-1)!.id } },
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
    expect(await h.api('GET', `tickets/${ticket.id}`)).toMatchObject({ body: {
      reportDelivery: { body: { id: 'body', status: 'sent' }, artifactIds: ['first', 'second'] },
      artifactDeliveries: [{ id: 'first', status: 'sent', retryable: false }, { id: 'second', status: 'pending', retryable: true }],
    } })
    expect(h.runtime.outbox.retryArtifact('other', 'second')).toBe(false)
    expect(h.runtime.outbox.retryArtifact(ticket.id, 'first')).toBe(false)
    expect(h.runtime.outbox.retryArtifact(ticket.id, 'second')).toBe(true)
    await h.runtime.sendReplies()
    expect(h.runtime.store.receipts.get('second')).toMatchObject({ status: 'sent', externalId: 'external-id' })
    expect(text).toHaveBeenCalledTimes(1)
    expect(media).toHaveBeenCalledTimes(3)
  } finally { published.mockRestore() }
})
