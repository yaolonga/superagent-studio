/** Reliable outbound message delivery backed by persistent receipts and retried reply effects. */
import { canDeliverResult, heldReport, latestAssignment, reportFreshness, type OutboundMessage, type Outbox as OutboxPort, type ReplyStatus, type Ticket } from '@superagent-studio/core'
import type { Commands } from '../infra/commands.ts'
import { checkedImText, choiceText } from '../infra/text.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { FAILURES_BEFORE_ERROR, Later, type Effects } from './effects.ts'
import type { Store } from './store.ts'

export interface OutboxHost {
  authorizationIssue?(ticket: Ticket): string | undefined
  readonly store: Pick<Store, 'atomic' | 'receipts' | 'tickets'>
  readonly effects: Pick<Effects, 'enqueue' | 'cancel' | 'handle' | 'idle'>
  readonly sources: Pick<SourceRegistry, 'instance' | 'channelAllowed' | 'send'> & Partial<Pick<SourceRegistry, 'sendArtifact'>>
  readonly artifacts?: Pick<import('@superagent-studio/agent-host/remote/artifacts/store').ArtifactStore, 'verified'>
  readonly commands: Commands
  relay?(id: string, text: string): void
  onSent?(message: Pick<OutboundMessage, 'channel' | 'ticketId'>): void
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
  private reportProblem(receipt: OutboundMessage, reason: 'messageDeliveryUnknown' | 'artifactDeliveryUnknown' | 'artifactUnavailable' | 'artifactUnsupported') {
    const { store } = this.host
    store.atomic(() => {
      store.receipts.settle(receipt, reason)
      this.host.relay?.(`delivery-check:${receipt.id}`, JSON.stringify({
        kind: 'delivery_check', reason, ticket_id: receipt.ticketId, receipt_id: receipt.id, source: receipt.channel.source,
        note: 'Check the original conversation and approved evidence before any further action. This notice does not authorize resending.',
      }))
    })
  }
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
    const check = (owner?: Ticket) => {
      if (!receipt.ticketId) return true
      if (!owner || owner.ended?.by === 'human') {
        store.receipts.settle(receipt, 'reportSuperseded')
        return false
      }
      const issue = this.host.authorizationIssue?.(owner)
      if (issue) throw new Later(issue)
      return true
    }
    if (!check(ticket)) return
    // A permanently unreachable target (such as a recalled message or deleted Issue) settles as `channelGone` so its receipt prevents retries.
    if (receipt.artifact) {
      const parent = store.receipts.get(receipt.artifact.parentId)
      if (!parent || parent.ticketId !== receipt.ticketId || parent.reportVersion !== receipt.artifact.reportVersion || parent.status === 'dropped') { store.receipts.settle(receipt, 'channelGone'); return }
      if (parent.status !== 'sent') throw new Later('The report reply has not gone out')
      const artifact = await this.host.artifacts?.verified(receipt.artifact.id, commands.signal)
      if (store.receipts.get(id)?.status !== 'pending') return
      if (this.host.paused() || !sources.instance(receipt.channel.source)?.enabled) throw new Later('Delivery paused during artifact verification')
      if (!sources.channelAllowed(receipt.channel)) { store.receipts.settle(receipt, 'channelIgnored'); return }
      const fresh = receipt.ticketId && store.tickets.get(receipt.ticketId)
      const owner = fresh ? latestAssignment(fresh) : undefined
      const approved = heldReport(owner) ?? owner?.report
      if (fresh && approved?.version === version && reportFreshness(fresh) === 'pending' && fresh.ended?.by !== 'human') {
        throw new Later('New input arrived during artifact verification')
      }
      if (!fresh || approved?.version !== version || !canDeliverResult(fresh)) { store.receipts.settle(receipt, 'reportSuperseded'); return }
      if (!artifact || artifact.ref.scope.ticketId !== receipt.ticketId || artifact.ref.scope.assignmentId !== owner?.id
        || !approved?.artifactIds?.includes(receipt.artifact.id)) { this.reportProblem(receipt, 'artifactUnavailable'); return }
      if (!check(fresh)) return
      const result = await sources.sendArtifact?.(receipt, artifact, commands)
      if (result?.state === 'sent') {
        store.receipts.settle(receipt, 'sent', result.externalId)
        this.host.onSent?.(receipt)
      }
      else if (result?.state === 'gone') store.receipts.settle(receipt, 'channelGone')
      else this.reportProblem(receipt, result?.state === 'unknown' ? 'artifactDeliveryUnknown' : 'artifactUnsupported')
      return
    }
    const result = await sources.send(receipt, commands)
    if (result === 'waiting') throw new Later('The Source is not installed')
    if (result === 'unknown') return this.reportProblem(receipt, 'messageDeliveryUnknown')
    store.receipts.settle(receipt, result === 'gone' ? 'channelGone' : 'sent')
    if (result !== 'gone') this.host.onSent?.(receipt)
  }
}
