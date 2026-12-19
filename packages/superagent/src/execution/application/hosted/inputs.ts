/**
 * Input formatting, attachment staging, devlog context recall, and runtime prompt-update helpers for `HostedAgentDriver`.
 */
import type { Ticket, TicketInput, Trigger } from '@superagent-studio/core'
import type { DevlogStore } from '../../../app/devlog.ts'
import type { Prompts } from '../../../app/prompts.ts'
import type { Store } from '../../../app/store.ts'
import { type Variable } from '../../../app/execution-environment.ts'
import { KV } from '../../../kv.ts'
import { ASSIGNMENT_CHARS, RETRIED, batchOf, capped, inputMessage, inputResource, triggerMessage } from '../messages.ts'
import type { ExecutionBrief, ExecutionInput, ExecutionTurn } from '@superagent-studio/contracts/hosted'
import { canonicalDigest } from '../target-resolver.ts'

export interface HostedInputDeps {
  readonly store: Pick<Store, 'triggers'> & {
    readonly devlog?: Pick<DevlogStore, 'recall' | 'activeDecisions'>
  }
  readonly prompts: Pick<Prompts, 'current' | 'compose' | 'skills'>
  resolveAttachments?(ticket: Ticket, trigger: Trigger, text: string, workDir: string, signal?: AbortSignal): Promise<Array<{ kind: 'image' | 'file'; path: string; name: string }>>
  environment(ticket: Ticket): Variable[]
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  repliedTo(trigger: Trigger): Trigger | undefined
}

/** Remote Workers receive Ticket policy and team skills, with no control-plane executable or workspace paths. */
export function composeHostedContext(
  deps: Pick<HostedInputDeps, 'prompts' | 'environment'>,
  ticket: Ticket,
  version: ReturnType<Prompts['current']>,
  remote: boolean,
) {
  const variables = deps.environment(ticket).filter(variable => !remote || (variable.owner === 'executor' && variable.key !== 'DSH_SUPERAGENT_DIR'))
  const promptBody = deps.prompts.compose(version.config, 'worker', variables)
  const sources = remote ? Object.entries(version.config.skills ?? {}) : deps.prompts.skills(version.config)
  const skills = sources.map(([name, content]) => ({
    name, revision: String(version.revision), content: [{ kind: 'text' as const, text: content }],
  }))
  return { promptBody, skills }
}

/** The delivery queue can prepend a resume marker or reclaimed inputs ahead of older ticket history. */
export function pendingHostedInputs(ticket: Ticket): TicketInput[] {
  const byId = new Map(ticket.inputs.map(input => [input.id, input]))
  return [...new Set(ticket.undelivered)].flatMap(id => byId.get(id) ?? [])
}

/** Allocate in delivery order across turns, retries and Assignments. A replay reuses the frozen command. */
export function sequenceHostedInputs(store: Pick<Store, 'get' | 'set' | 'atomic'>, ticket: Ticket, inputs: ExecutionInput[]): number {
  if (!inputs.length) return 0
  const key = KV.hosted.inputSeq(ticket.id)
  return store.atomic(() => {
    let seq = store.get(key) ?? Math.max(0, ticket.inputs.length - ticket.undelivered.length)
    for (const input of inputs) input.ticketSeq = ++seq
    store.set(key, seq)
    return seq
  })
}

/** Converts domain `TicketInput` items into bounded, multimodal `ExecutionInput` records. */
export async function formatHostedInputs(
  deps: Pick<HostedInputDeps, 'store' | 'resolveAttachments' | 'sourceLink' | 'repliedTo'>,
  ticket: Ticket,
  inputs: Ticket['inputs'],
  signal?: AbortSignal,
): Promise<ExecutionInput[]> {
  const out: ExecutionInput[] = []
  const workDir = ticket.execution?.directory ?? ''
  for (let i = 0; i < inputs.length; i++) {
    const item = inputs[i]!
    let text = item.kind === 'text' ? item.text : item.kind === 'note' ? `Orchestrator note: ${item.text}` : undefined
    const attachments: Array<{ kind: 'image' | 'file'; path: string }> = []
    const attachmentLines: string[] = []
    if (item.kind === 'trigger') {
      const trigger = deps.store.triggers.get(item.triggerId)
      const parent = trigger ? deps.repliedTo(trigger) : undefined
      const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(entry => entry.kind === 'trigger' && entry.triggerId === parent.id))
      const card = trigger ? triggerMessage(trigger, await deps.sourceLink(trigger, signal), item.note, seen ? undefined : parent) : undefined
      text = inputMessage(item, card)
      if (trigger && workDir && deps.resolveAttachments) {
        const targets = [trigger, ...(parent && !seen ? [parent] : [])]
        for (const entry of targets) {
          try {
            const attached = await deps.resolveAttachments(ticket, entry, entry.text, workDir, signal)
            for (const att of attached) {
              attachments.push({ kind: att.kind, path: att.path })
              attachmentLines.push(`- [${att.kind}] ${att.name}: ${att.path}`)
            }
          } catch {
            // Ignore failed attachment downloads cleanly.
          }
        }
      }
    } else if (text === undefined) {
      text = inputMessage(item)
    }
    const bounded = text && text.length > ASSIGNMENT_CHARS
      ? JSON.stringify(capped(text, ASSIGNMENT_CHARS, inputResource(ticket.id, item.id)))
      : (text ?? '')
    const fullText = attachmentLines.length
      ? `${bounded}\n\n## Downloaded Attachments (readable in workspace)\n${attachmentLines.join('\n')}`
      : bounded
    out.push({
      id: item.id,
      ticketSeq: i + 1,
      source: item.kind === 'trigger' ? (item.context ? 'context' : 'followup') : item.kind === 'note' ? 'system-note' : 'request',
      ...(item.kind === 'trigger' ? { triggerId: item.triggerId } : {}),
      content: [
        { kind: 'text', text: fullText },
        ...attachments,
      ],
    })
  }
  return out
}

/** Builds the initial turn inputs for a fresh or resumed attempt, including origin batch, resume note, and devlog priors. */
export async function buildInitialHostedTurnInputs(
  deps: Pick<HostedInputDeps, 'store' | 'resolveAttachments' | 'sourceLink' | 'repliedTo'>,
  params: {
    ticket: Ticket
    attemptId: string
    workDir: string
    origin?: Trigger
    pendingInputs: Ticket['inputs']
    continuityKind: 'new' | 'resume' | 'rebuild'
  },
): Promise<ExecutionInput[]> {
  const { ticket, attemptId, workDir, origin, pendingInputs, continuityKind } = params
  const batchTriggers = batchOf(deps, ticket)
  const asTriggerInput = (t: Trigger): TicketInput => ({
    id: t.id,
    kind: 'trigger',
    triggerId: t.id,
    at: t.at,
    ...(t.human ? { human: true as const } : {}),
  })
  const batch = [...(origin ? [origin] : []), ...batchTriggers]
  const originCards = [...new Map(batch.map(item => [item.id, item])).values()].map(asTriggerInput)
  // A queued correction must augment the original request. Reuse a real pending input's ID for read evidence.
  const pendingIds = new Set(pendingInputs.map(input => input.id))
  const pendingTriggers = new Set(pendingInputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : []))
  const initialTicketInputs = continuityKind === 'resume' ? pendingInputs : [
    ...originCards.filter(input => !pendingIds.has(input.id) && input.kind === 'trigger' && !pendingTriggers.has(input.triggerId)),
    ...pendingInputs,
  ]

  const turnInputs = await formatHostedInputs(deps, ticket, initialTicketInputs)
  if (!turnInputs.length && continuityKind === 'resume') {
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried'
    turnInputs.push({
      id: `resume-${attemptId}`,
      ticketSeq: ticket.inputs.length + 1,
      source: 'system-note',
      content: [{
        kind: 'text',
        text: retried
          ? RETRIED
          : 'The previous turn was interrupted. Continue the assignment from the current worktree, git history, and thread state.',
      }],
    })
  }
  if (continuityKind === 'new' && deps.store.devlog) {
    const priors = deps.store.devlog.recall({ term: `${ticket.title} ${ticket.execution?.assignment ?? ''}`, limit: 3 }, workDir)
    const activeDecisions = deps.store.devlog.activeDecisions(5)
    if (activeDecisions.length || priors.length) {
      turnInputs.push({
        id: `context-${attemptId}`,
        ticketSeq: (turnInputs.at(-1)?.ticketSeq ?? ticket.inputs.length) + 1,
        source: 'system-note',
        content: [{
          kind: 'text',
          text: JSON.stringify({
            ...(activeDecisions.length ? {
              active_decisions: activeDecisions.map(d => ({
                seq: d.seq, decision: d.decision, reasoning: d.reasoning, context_slug: d.contextSlug,
              })),
            } : {}),
            ...(priors.length ? {
              devlog_priors: priors.map(p => ({
                slug: p.slug, hook: p.hook, summary: p.summary, ...(p.lesson ? { lesson: p.lesson } : {}),
              })),
            } : {}),
          }),
        }],
      })
    }
  }
  return turnInputs
}

/** Composes an updated prompt/skills payload when the operator edited prompts during a running hosted attempt. */
export function buildPromptContextUpdate(
  deps: Pick<HostedInputDeps, 'prompts' | 'environment'>,
  ticket: Ticket,
  knownRevision: string | undefined,
  remote = false,
): { revision: string; update: ExecutionTurn['contextUpdate'] } | undefined {
  const currentPrompt = deps.prompts.current()
  const revision = String(currentPrompt.revision)
  if (knownRevision === undefined || knownRevision === revision) return undefined
  const { promptBody, skills } = composeHostedContext(deps, ticket, currentPrompt, remote)
  const prompt: ExecutionBrief['prompt'] = {
    revision,
    digest: canonicalDigest(promptBody),
    content: [{ kind: 'text', text: promptBody }],
  }
  return { revision, update: { prompt, skills } }
}
