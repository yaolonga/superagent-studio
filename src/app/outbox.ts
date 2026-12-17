/** Reliable outbound message delivery backed by persistent receipts and retried reply effects. */
import { canDeliverResult, heldReport, latestAssignment, reportFreshness, type OutboundMessage, type Outbox as OutboxPort, type ReplyStatus } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { checkedImText, choiceText } from '../infra/text.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { FAILURES_BEFORE_ERROR, Later, type Effects } from './effects.ts'
import type { Store } from './store.ts'

export interface OutboxHost {
  readonly store: Pick<Store, 'atomic' | 'receipts' | 'tickets'>
  readonly effects: Pick<Effects, 'enqueue' | 'cancel' | 'handle' | 'idle'>
  readonly sources: Pick<SourceRegistry, 'instance' | 'channelAllowed' | 'send'> & Partial<Pick<SourceRegistry, 'sendArtifact'>>
  readonly artifacts?: Pick<import('../execution/remote/artifacts/store.ts').ArtifactStore, 'published'>
  readonly commands: Commands
  paused(): boolean
}

/**
 * Persists outbound channel messages as receipts and delivers them sequentially through `Effects` and `SourceRegistry`.
 * Implements the core `Outbox` port for `Engine` and source contexts, ensuring per-conversation ordering for each ticket until an earlier message fails repeatedly.
 * Messages wait while processing is paused or their source is unavailable, and settle as dropped when the target conversation is ignored or gone.
 */
export class Outbox implements OutboxPort {
  constructor(private readonly host: OutboxHost) {
    host.effects.handle('reply', (_payload, id) => this.deliver(id), { limit: () => host.paused() ? 0 : 1, retry: [5000, 300_000] })
  }
  /** Record a message receipt and enqueue its delivery effect atomically; duplicate message IDs are ignored. */
  send(message: OutboundMessage): void {
    // Validate IM reply length here; acknowledgements are already validated when decided.
    if (!message.artifact && message.kind === 'reply' && (message.channel.source === 'feishu' || message.channel.source === 'dingtalk')) {
      checkedImText(message.text)
      if (message.interaction) checkedImText(choiceText(message.interaction.question, message.interaction.options))
    }
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.add(message)) effects.enqueue('reply', message.id, {}) })
  }
  retryArtifact(ticketId: string, id: string): boolean {
    const { store, effects } = this.host
    return store.atomic(() => {
      const receipt = store.receipts.get(id)
      if (receipt?.ticketId !== ticketId || !store.receipts.retryableArtifact(id)) return false
      effects.enqueue('reply', id, {})
      return true
    })
  }
  status(id: string): ReplyStatus | undefined { return this.host.store.receipts.get(id)?.status }
  withdraw(id: string): void {
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.withdraw(id)) effects.cancel('reply', id) })
  }
  sent(): Promise<void> { return this.host.effects.idle('reply') }
  private async deliver(id: string): Promise<void> {
    const { store, sources, commands } = this.host
    const receipt = store.receipts.get(id)
    if (receipt?.status !== 'pending') return
    const version = receipt.reportVersion ?? receipt.artifact?.reportVersion
    const ticket = receipt.ticketId ? store.tickets.get(receipt.ticketId) : undefined
    const assignment = ticket && latestAssignment(ticket)
    const report = heldReport(assignment) ?? assignment?.report
    const freshness = ticket && report?.state === 'ready' ? reportFreshness(ticket) : undefined
    if (version) {
      if (ticket && report?.version === version && freshness === 'pending' && ticket.ended?.by !== 'human') {
        throw new Later('A follow-up needs classification before this report can be sent')
      }
      if (!ticket || report?.version !== version || !canDeliverResult(ticket)) {
        store.receipts.settle(receipt, 'reportSuperseded')
        return
      }
    }
    if (!sources.instance(receipt.channel.source)?.enabled) throw new Later('The Source is off or not installed')
    // Hold later messages for the same ticket and conversation behind an earlier pending message until it exceeds the failure threshold.
    // A held result must not block the acknowledgement of the new request or an independent answer.
    const heldVersion = !version && freshness && freshness !== 'current' ? report?.version : undefined
    if (store.receipts.behind(id, FAILURES_BEFORE_ERROR, heldVersion)) throw new Later('An earlier message of this ticket to this conversation waits')
    if (!sources.channelAllowed(receipt.channel)) { store.receipts.settle(receipt, 'channelIgnored'); return }
    // A permanently unreachable target (such as a recalled message or deleted Issue) settles as `channelGone` so its receipt prevents retries.
    if (receipt.artifact) {
      const parent = store.receipts.get(receipt.artifact.parentId)
      if (!parent || parent.ticketId !== receipt.ticketId || parent.reportVersion !== receipt.artifact.reportVersion || parent.status === 'dropped') { store.receipts.settle(receipt, 'channelGone'); return }
      if (parent.status !== 'sent') throw new Later('The report reply has not gone out')
      const artifact = this.host.artifacts?.published(receipt.artifact.id)
      if (!artifact || artifact.ref.scope.ticketId !== receipt.ticketId) { store.receipts.settle(receipt, 'artifactUnavailable'); return }
      const result = await sources.sendArtifact?.(receipt, artifact, commands)
      if (result?.state === 'sent') store.receipts.settle(receipt, 'sent', result.externalId)
      else store.receipts.settle(receipt, result?.state === 'gone' ? 'channelGone' : result?.state === 'unknown' ? 'artifactDeliveryUnknown' : 'artifactUnsupported')
      return
    }
    const result = await sources.send(receipt, commands)
    if (result === 'waiting') throw new Later('The Source is not installed')
    store.receipts.settle(receipt, result === 'gone' ? 'channelGone' : 'sent')
  }
}
