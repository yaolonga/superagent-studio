/** Turn-local projection of ACP updates. Replay, reasoning and provider metadata are not worker reports. */
import type { ExecutionEventPayload, ExecutionTurn, JsonValue } from '@superagent-studio/contracts/hosted'
import type { AcpLaunch } from './catalog.ts'
import { isRecord } from './transport.ts'

type Emit = (event: ExecutionEventPayload) => Promise<void>
type Tool = NonNullable<Extract<ExecutionEventPayload, { kind: 'progress' }>['tool']>
interface PermissionPolicy {
  decide: NonNullable<AcpLaunch['permission']>
  request(category: 'command' | 'file' | 'other', description: string, details: JsonValue): Promise<boolean>
}
const text = (value: unknown): string => typeof value === 'string' ? value : ''

function category(kind: unknown): Tool['category'] {
  if (kind === 'execute') return 'command'
  if (kind === 'read' || kind === 'edit' || kind === 'delete' || kind === 'move') return 'file'
  if (kind === 'search') return 'search'
  return 'tool'
}

function toolOutput(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.map(block => {
    if (!isRecord(block)) return ''
    const part = block.type === 'content' && isRecord(block.content) ? block.content : block
    return part.type === 'text' ? text(part.text) : ''
  }).filter(Boolean).join('\n').slice(-8192)
}

/** Records per-turn input evidence and correlates partial updates to their original tool calls. */
export class AcpUpdates {
  private readonly tools = new Map<string, Tool>()
  private consumed = false
  private observed = false
  private candidate = ''
  constructor(private readonly turn: ExecutionTurn, private readonly emit: Emit, private readonly permissions?: PermissionPolicy) {}

  private async evidence(level: 'turn-observed' | 'consumed'): Promise<void> {
    if (!this.observed) {
      this.observed = true
      await this.receipt('turn-observed')
    }
    if (level === 'consumed' && !this.consumed) {
      this.consumed = true
      await this.receipt('consumed')
    }
  }

  private receipt(evidence: 'turn-observed' | 'consumed'): Promise<void> {
    return this.emit({ kind: 'input.evidence', receipt: {
      turnId: this.turn.id, inputIds: this.turn.inputs.map(input => input.id), evidence, at: new Date().toISOString(),
    } })
  }

  async update(value: unknown): Promise<void> {
    if (!isRecord(value)) return
    const turnId = this.turn.id
    const kind = value.sessionUpdate
    if (kind === 'agent_message_chunk' && isRecord(value.content) && value.content.type === 'text') {
      const chunk = text(value.content.text)
      if (!chunk) return
      await this.evidence('consumed')
      this.candidate = (this.candidate + chunk).slice(-128 * 1024)
      await this.emit({ kind: 'progress', turnId, text: chunk })
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const itemId = text(value.toolCallId)
      if (!itemId) return
      await this.evidence('turn-observed')
      const previous = this.tools.get(itemId)
      const name = text(value.title) || previous?.name || 'ACP tool'
      const output = toolOutput(value.content)
      const tool: Tool = {
        name, summary: name, category: value.kind ? category(value.kind) : previous?.category ?? 'tool',
        status: value.status === 'failed' ? 'error' : value.status === 'completed' ? 'done' : 'running',
        ...(output ? { output } : {}),
      }
      if (tool.status === 'running') this.tools.set(itemId, tool)
      else this.tools.delete(itemId)
      await this.emit({ kind: 'progress', turnId, itemId, text: output || name, tool })
    } else if (kind === 'plan' && Array.isArray(value.entries)) {
      const plan = value.entries.filter(isRecord).map(entry => `${text(entry.status)} ${text(entry.content)}`.trim()).filter(Boolean).join('\n')
      if (plan) await this.emit({ kind: 'progress', turnId, nativeKind: 'plan', text: plan })
    } else if (kind === 'usage_update' && Number.isSafeInteger(value.used) && Number.isSafeInteger(value.size)) {
      // Context occupation is a snapshot. It cannot be summed as billable model usage.
      const cost = isRecord(value.cost) && typeof value.cost.amount === 'number' && typeof value.cost.currency === 'string'
        ? `, ${value.cost.amount} ${value.cost.currency}` : ''
      await this.emit({ kind: 'progress', turnId, nativeKind: 'usage_update', text: `Context ${value.used}/${value.size}${cost}` })
    }
  }

  async permission(params: Record<string, unknown>): Promise<unknown> {
    const allow = Array.isArray(params.options) ? params.options.find(item => isRecord(item) && item.kind === 'allow_once') : undefined
    const reject = Array.isArray(params.options) ? params.options.find(item => isRecord(item) && item.kind === 'reject_once') : undefined
    const call = isRecord(params.toolCall) ? params.toolCall : {}
    const decision = this.permissions?.decide(call.kind) ?? 'deny'
    let approved = decision === 'allow-once'
    if (decision === 'ask' && this.permissions && typeof allow?.optionId === 'string' && allow.optionId) {
      approved = await this.permissions.request(call.kind === 'execute' ? 'command' : ['read', 'edit', 'delete', 'move'].includes(text(call.kind)) ? 'file' : 'other',
        text(call.title) || 'ACP tool permission request', { toolCall: call as JsonValue })
    }
    if (approved && typeof allow?.optionId === 'string' && allow.optionId) {
      return { outcome: { outcome: 'selected', optionId: allow.optionId } }
    }
    await this.emit({ kind: 'warning', error: {
      code: 'ACP_PERMISSION_DENIED', message: 'ACP tool permission was not approved by the configured policy or control plane.',
      phase: 'tool', retryable: false,
    } })
    return typeof reject?.optionId === 'string' && reject.optionId
      ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } }
  }

  async complete(): Promise<void> {
    await this.evidence('consumed')
    if (this.candidate.trim()) await this.emit({ kind: 'result.candidate', turnId: this.turn.id, content: [{ kind: 'text', text: this.candidate }] })
  }
}
