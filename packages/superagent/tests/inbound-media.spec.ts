import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Ticket, Trigger } from '@superagent-studio/core'
import { Store } from '../src/app/store.ts'
import { ticketDetail } from '../src/app/views/tickets.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { downloadTriggerAttachments } from '../src/sources/inbound-media.ts'
import { dingtalkTrigger } from '../src/sources/dingtalk/trigger.ts'
import { formatHostedInputs } from '../src/execution/application/hosted/inputs.ts'
import { InboundAttachmentsError, recordAttachmentStatus, type AttachmentResolver } from '../src/execution/application/attachments.ts'

const at = '2026-01-01T00:00:00.000Z'
const trigger: Trigger = {
  id: 'source-1', source: 'studio', human: true, threads: [{ source: 'studio', id: 'thread-1' }],
  actor: { source: 'studio', id: 'owner' }, at, text: 'Inspect the two files.',
  meta: { attachments: [{ id: 'ok', name: 'file-a.md', kind: 'file' }, { id: 'later', name: 'file-b.md', kind: 'file' }] },
}
let store: Store
let dir: string
let ticket: Ticket
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'inbound-'))
  store = new Store(join(dir, 'test.sqlite'))
  ticket = { id: 't1', title: 'Inspect', decisionId: 'd1', channels: [], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit', policyVersion: 'v1', actor: trigger.actor, basis: { via: 'listed' }, scope: 'docs' },
    origin: { triggerId: trigger.id, triggerIds: [trigger.id] },
    assignments: [{ id: 'a1', state: 'running', createdAt: at }],
    execution: { name: 'docs', directory: dir, assignment: 'Inspect' },
    inputs: [{ kind: 'trigger', id: 'i1', triggerId: trigger.id, at, human: true }], undelivered: ['i1'] }
  store.triggers.save(trigger)
  store.tickets.save(ticket)
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function detail() {
  const sources = new SourceRegistry(() => store.settings())
  return ticketDetail({ store, sources, links: () => ({ url: 'https://example.test/source', label: { zh: '来源', en: 'Source' } }) }, ticket.id)!
}
function format(readStudioAttachment: (id: string) => Promise<Buffer>, signal?: AbortSignal) {
  const resolveAttachments: AttachmentResolver = (current, entry, text, workDir, signal, contextOnly, onStatus) =>
    downloadTriggerAttachments({ trigger: entry, text, workDir, signal, contextOnly, readStudioAttachment,
      onStatus: items => { recordAttachmentStatus(store, current, items); onStatus?.(items) } })
  return formatHostedInputs({ store, resolveAttachments, sourceLink: async () => ({}), repliedTo: () => undefined },
    ticket, ticket.inputs, signal)
}

it('retries only the failed item, then gives both real files to a hosted Worker and exposes their receipts', async () => {
  let retry = true
  const read = vi.fn(async (id: string) => {
    if (id === 'later' && retry) { retry = false; throw new Error('offline') }
    return Buffer.from(id)
  })
  const result = await format(read)
  expect(read.mock.calls.map(([id]) => id)).toEqual(['ok', 'later', 'later'])
  expect(result[0]!.content.flatMap(item => item.kind === 'file' ? [readFileSync(item.path, 'utf8')] : [])).toEqual(['ok', 'later'])
  expect(detail().inboundAttachments).toMatchObject([
    { name: 'file-a.md', status: 'staged', attempts: 1 }, { name: 'file-b.md', status: 'staged', attempts: 2 },
  ])
})

it('blocks the whole input after three attempts, keeps the queue intact, and rejects stale status after retry', async () => {
  const read = vi.fn(async (id: string) => {
    if (id === 'later') throw new Error('private response')
    return Buffer.from(id)
  })
  await expect(format(read)).rejects.toThrow(/必需附件.*file-b.md/)
  expect(read).toHaveBeenCalledTimes(4)
  const records = detail().inboundAttachments
  expect(records).toMatchObject([{ status: 'staged' }, { status: 'missing', required: true, attempts: 3 }])
  expect(JSON.stringify(records)).not.toContain('private response')
  expect(JSON.stringify(records)).not.toContain('.dsh-attachments')
  expect(store.tickets.get(ticket.id)!.undelivered).toEqual(['i1'])
  store.tickets.save({ ...ticket, assignments: [{ id: 'a2', state: 'pending', createdAt: at }] })
  recordAttachmentStatus(store, ticket, [{ ...records[1]!, status: 'staged' }])
  expect(detail().inboundAttachments).toEqual(records)
  ticket = store.tickets.get(ticket.id)!
  await format(async id => Buffer.from(id))
  expect(detail().inboundAttachments.map(item => item.status)).toEqual(['staged', 'staged'])
})

it('marks optional failure in both the prompt and ticket, and never publishes an empty attachment path', async () => {
  store.triggers.save({ ...trigger, meta: { attachments: [{ kind: 'file', name: 'optional.md', id: 'missing', required: false }] } })
  const result = await format(async () => Buffer.alloc(0))
  expect(result[0]!.content).toEqual([{ kind: 'text', text: expect.stringContaining('[optional, unavailable] optional.md') }])
  expect(detail().inboundAttachments).toMatchObject([{ status: 'missing', required: false, reason: '文件为空' }])
})

it('does not turn cancellation into a blocked ticket or start another fetch', async () => {
  const ctl = new AbortController()
  const read = vi.fn(async () => { ctl.abort(new Error('shutdown')); throw new Error('interrupted') })
  await expect(format(read, ctl.signal)).rejects.toThrow('shutdown')
  expect(read).toHaveBeenCalledOnce()
  expect(detail().inboundAttachments).toEqual([])
})

it('blocks a DingTalk file without a download code and a Feishu image without the source tool', async () => {
  const file = dingtalkTrigger({ msgId: 'm1', conversationId: 'c1', conversationType: '1', senderId: 's1',
    msgtype: 'file', content: { fileName: 'unavailable.md' } })!
  await expect(downloadTriggerAttachments({ trigger: file, text: file.text, workDir: dir })).rejects.toThrow(/unavailable.md/)
  const image = { ...trigger, source: 'feishu', text: '![Screenshot](img_key)', meta: { messageId: 'om_msg' } }
  await expect(downloadTriggerAttachments({ trigger: image, text: image.text, workDir: dir })).rejects.toBeInstanceOf(InboundAttachmentsError)
  await expect(downloadTriggerAttachments({ trigger: image, text: 'Use file_path in this function.', workDir: dir })).resolves.toEqual([])
})
