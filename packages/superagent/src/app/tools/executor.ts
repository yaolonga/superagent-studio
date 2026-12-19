/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { latestAssignment, liveTicket, reportableInputIds, UserError, type EngineForExecutor, type RequirementCheck, type Ticket } from '@superagent-studio/core'
import { IM_WORDS } from '../../infra/text.ts'
import { claimPull, readPull } from '../../sources/repo/github/pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import { validateReportArtifacts } from '../report-artifacts.ts'
import { hasAssignmentPull, remoteAssignment } from '../review-evidence.ts'
import { devlogTools } from './devlog.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'
import type { RepoDeliveryService } from '../delivery/service.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'unaffected' | 'followForContext' | 'inputsRead' | 'inputsDelivered'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'> & { readonly devlog?: Store['devlog'] }
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  /** Ticket-scoped Forge delivery service. It is optional for lightweight test hosts and legacy embedders. */
  readonly delivery?: RepoDeliveryService
  sendReplies(): Promise<void>
}

const FullShaSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i)
const IdempotencySchema = z.string().trim().min(1).max(512).optional()

export interface ExecutorToolBinding { ref?: AttemptRef; turnId?: string; isCurrent(): boolean }

function deliveryTools(host: ExecutorToolsHost, ticket: Ticket, execution?: ExecutorToolBinding): Tool[] {
  if (!host.delivery) return []
  const scope = { ticketId: ticket.id, get assignmentId() { return latestAssignment(host.store.tickets.get(ticket.id) ?? ticket)?.id ?? '' },
    ...(execution?.ref ? { ref: execution.ref } : {}),
    ...(execution?.turnId ? { turnId: execution.turnId } : {}), ...(execution ? { isCurrent: execution.isCurrent } : {}) }
  return [
    tool({
      name: 'repo_pr_inspect',
      description: 'Inspect the current Ticket delivery PR through the control plane. A PR number may only identify this Ticket\'s bound PR.',
      schema: z.object({ pr_number: z.number().int().positive().optional() }).strict(),
      execute: (args, signal) => host.delivery!.inspect(scope, args, signal),
    }),
    tool({
      name: 'repo_pr_create_or_adopt',
      description: 'Create or adopt one PR for the frozen Ticket branch after pushing it with native git. The control plane chooses repository and base branch.',
      schema: z.object({
        head_sha: FullShaSchema,
        title: z.string().trim().min(1).max(1024),
        body: z.string().max(65000),
        head_ref: z.string().trim().min(1).max(512).optional(),
        draft: z.boolean().optional(),
        idempotency_key: IdempotencySchema,
      }).strict(),
      execute: (args, signal) => host.delivery!.create(scope, args, signal),
    }),
    tool({
      name: 'repo_pr_update',
      description: 'Update the title and/or body of the open Ticket delivery PR authored by the configured account. Cannot change base branch or PR state.',
      schema: z.object({
        pr_number: z.number().int().positive().optional(),
        title: z.string().trim().min(1).max(1024).optional(),
        body: z.string().max(65000).optional(),
      }).strict(),
      execute: (args, signal) => host.delivery!.update(scope, args, signal),
    }),
    tool({
      name: 'repo_pr_comment',
      description: 'Add an idempotent top-level comment to the Ticket delivery PR.',
      schema: z.object({ pr_number: z.number().int().positive().optional(), body: z.string().trim().min(1).max(60000), idempotency_key: IdempotencySchema }).strict(),
      execute: (args, signal) => host.delivery!.comment(scope, args, signal),
    }),
    tool({
      name: 'repo_review_reply',
      description: 'Reply idempotently to a review thread root belonging to the Ticket delivery PR.',
      schema: z.object({ pr_number: z.number().int().positive().optional(), comment_id: z.string().regex(/^[1-9][0-9]{0,30}$/), body: z.string().trim().min(1).max(60000), idempotency_key: IdempotencySchema }).strict(),
      execute: (args, signal) => host.delivery!.reply(scope, args, signal),
    }),
    tool({
      name: 'repo_review_thread_resolve',
      description: 'Resolve one review thread belonging to the Ticket delivery PR when the configured Forge supports it.',
      schema: z.object({ pr_number: z.number().int().positive().optional(), thread_id: z.string().trim().min(1).max(512) }).strict(),
      execute: (args, signal) => host.delivery!.resolve(scope, args, signal),
    }),
  ]
}

const HumanOptionsSchema = z.array(z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  label: z.string().trim().min(1).max(40),
}).strict()).min(1).max(5)

const HumanQuestionsSchema = z.array(z.object({
  key: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).describe('Stable question key; retain it while the same independent question remains pending.'),
  question: z.string().trim().min(1).max(1000),
  options: HumanOptionsSchema.optional().describe('Provide finite choices for confirmation or selection; omit for an open text question.'),
  askedBy: z.string().optional().describe('Original human trigger that raised this question, when different from the ticket requester.'),
}).strict()).max(10)

const RequirementCheckSchema = z.array(z.object({
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/),
  requirement: z.string().trim().min(1).max(500),
  status: z.enum(['pending', 'done', 'blocked', 'withdrawn']),
  evidence: z.string().trim().min(1).max(2000).optional(),
  criterion: z.number().int().positive().optional(),
  withdrawal_trigger_id: z.string().min(1).optional(),
}).strict()).min(1).max(40)

export function executorTools(host: ExecutorToolsHost, ticket: Ticket, execution?: ExecutorToolBinding): Tool[] {
  const ticketId = ticket.id
  return [
    ...deliveryTools(host, ticket, execution),
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    ...(host.store.devlog ? devlogTools(host.store.devlog, ticket) : []),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('Copy the exact existing thread key shown as thread by trigger/<id> or a thread resource; repository keys include provider, site and repository. Do not construct a key from an Issue or PR number.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related existing thread, such as an Issue or another PR, for context only. Copy its exact thread key from a resource.',
      schema: z.object({
        thread: z.string().describe('Exact existing thread key returned by a trigger or thread resource. Repository keys include provider, site and repository; never construct github:<number> from an Issue or PR number.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('Copy the existing <source>:<id> thread key from a trigger or thread resource')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a request beyond this ticket or for another one for a fresh assessment. For thanks or discussion requiring no work use unaffected, which does not request assessment. Never dismiss a change you have acknowledged.',
      schema: z.object({
        trigger_id: z.string().min(1),
        disposition: z.enum(['handback', 'unaffected']).optional(),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why it needs no work here.'),
      }).strict(),
      execute: async args => {
        if (args.disposition !== 'unaffected') return { trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }
        const current = host.store.tickets.get(ticketId)
        const assignmentId = current && latestAssignment(current)?.id
        if (!assignmentId || (execution && !execution.isCurrent())) throw new UserError('assignmentEnded')
        host.engine.unaffected(ticketId, assignmentId, args.trigger_id, args.reason)
        return { trigger_id: args.trigger_id, disposition: 'unaffected', queued: false }
      },
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        processed_trigger_ids: z.array(z.string().min(1)).optional().describe('With ready, list the human follow-ups you have read and completed without a separate acknowledgement.'),
        coverage: RequirementCheckSchema.optional().describe('Complete requirement self-check. Keep stable keys and submit the full snapshot read from ticket/<id>/coverage.'),
        coverage_revision: z.number().int().nonnegative().optional().describe('Revision from ticket/<id>/coverage.'),
        artifact_ids: z.array(z.string().uuid()).max(10).optional().describe('Published artifact IDs for a ready report; use publish_artifact first.'),
        commit_sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional().describe('Full Git commit SHA for this ready report. Remote PR delivery requires the current PR head SHA together with pr_number.'),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        human_action_options: HumanOptionsSchema.optional().describe('With human_action: choose suitable button labels for a finite confirmation or choice. A capable channel automatically renders a card; omit for an open question.'),
        human_actions: HumanQuestionsSchema.nullish().describe('Complete set of independently pending questions. Use instead of human_action for several questions; omission preserves them, null clears all. Retain unchanged questions and remove resolved ones.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${host.github.deployment.github.login} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        signal.throwIfAborted()
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        const assignment = latestAssignment(current)
        const assignmentId = assignment?.id, turnId = execution?.turnId ?? assignment?.turnId
        const coveredInputIds = execution?.ref && !execution.turnId ? [] : reportableInputIds(current)
        const acceptedInputIds = current.inputs.flatMap(input => input.kind === 'trigger' && input.disposition === 'accepted' ? [input.id] : [])
        const pull = args.pr_number != null ? await readPull(host.github, args.pr_number, signal) : undefined
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          signal.throwIfAborted()
          const fresh = host.store.tickets.get(ticketId)
          if (!fresh || !liveTicket(fresh)) throw new UserError('ticketEnded')
          const active = latestAssignment(fresh)
          if (active?.id !== assignmentId || (!execution && active?.turnId !== turnId)) throw new UserError('assignmentEnded')
          if (execution && !execution.isCurrent()) throw new UserError('assignmentEnded')
          const artifactIds = [...new Set(args.artifact_ids)]
          if ((artifactIds.length || args.commit_sha) && args.state !== 'ready') throw new Error('Artifacts and commit SHA require a ready report')
          if (args.state === 'ready' && remoteAssignment(fresh, host.resources.store) && (pull || hasAssignmentPull(fresh))) {
            if (!pull || !args.commit_sha) throw new Error('Remote PR delivery requires pr_number and commit_sha on the ready report')
            if (pull.head.sha !== args.commit_sha) throw new Error('The reported commit_sha does not match the current PR head. Verify and report the latest changes.')
          }
          validateReportArtifacts(host.resources.artifacts, artifactIds, execution?.ref)
          const refused = pull && claimPull(host.github, ticketId, pull)
          if (refused) throw new Error(refused)
          const coverage = args.coverage?.map(({ withdrawal_trigger_id, ...item }): RequirementCheck => ({ ...item,
            ...(withdrawal_trigger_id ? { withdrawalTriggerId: withdrawal_trigger_id } : {}) }))
          const report = { state: args.state, summary: args.summary, assignmentId, turnId, coveredInputIds, acceptedInputIds,
            ...(coverage ? { coverage } : {}), ...(args.coverage_revision !== undefined ? { coverageRevision: args.coverage_revision } : {}),
            ...(pull && args.state === 'ready' ? { pullNumber: pull.number, pullHead: pull.head.sha } : {}),
            ...(args.processed_trigger_ids?.length ? { processedTriggerIds: args.processed_trigger_ids } : {}),
            ...(artifactIds.length ? { artifactIds } : {}), ...(args.commit_sha ? { commitSha: args.commit_sha } : {}), ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.human_action_options !== undefined ? { options: args.human_action_options } : {}),
            ...(args.human_actions !== undefined ? { questions: args.human_actions } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          if (args.pr_number != null && args.state === 'ready') host.delivery?.markReported(ticketId, assignmentId ?? '', args.pr_number)
          const relay = reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(updated.coverage ? { coverage_revision: updated.coverage.revision } : {}),
            ...(updated.attention ? { attention: updated.attention, attentions: updated.attentions ?? [updated.attention] } : {}) }
        })
      },
    }),
  ]
}
