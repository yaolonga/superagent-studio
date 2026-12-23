/** Workspace and worker-session projections grouped by repository worktree and execution driver. */
import { latestAssignment, liveTicket, ticketStage, type Ticket, type TicketStage } from '@superagent-studio/core'
import type { ExecutionTarget, Placement } from '@superagent-studio/contracts/hosted'
import type { Store } from '../store.ts'
import { newestFirst } from './records.ts'

export interface WorkspaceExecutorMeta {
  kind: 'embedded-dsh' | 'hosted-agent'
  providerId: string
  placement: Placement
}

export interface WorkspaceSessionItem {
  id: string
  kind: 'dsh-session' | 'hosted-attempt'
  attemptNumber: number
  assignmentId: string
  state: string
  nativeThreadId: string
  createdAt: string
  /** Location at the time of this attempt, independent of the ticket's latest route. */
  location?: { executor: WorkspaceExecutorMeta; nodeId?: string; directory: string }
  hostStop?: 'confirmed' | 'unconfirmed'
  exitReason?: string
}

export type WorkspaceItem = {
  ticketId: string
  ticketTitle: string
  directory: string
  nodeId?: string
  worktreeName: string
  state: 'open' | 'ended'
  ended?: Ticket['ended']
  updatedAt: string
  executor: WorkspaceExecutorMeta
  sessions: WorkspaceSessionItem[]
} & TicketStage

export interface WorkspaceCategory {
  key: string
  kind: WorkspaceExecutorMeta['kind']
  providerId: string
  placement: Placement
  count: number
}

export interface WorkspacesView {
  items: WorkspaceItem[]
  categories: WorkspaceCategory[]
}

export function ticketExecutorMeta(store: Pick<Store, 'execution'>, ticketId: string): WorkspaceExecutorMeta {
  return executorMeta(store.execution.listRunsForTicket(ticketId).at(-1)?.target)
}

function executorMeta(target?: ExecutionTarget): WorkspaceExecutorMeta {
  if (!target) return { kind: 'embedded-dsh', providerId: 'dsh', placement: 'local' }
  return { kind: 'hosted-agent', providerId: target.providerId, placement: target.placement }
}

export function workspacesView(
  store: Pick<Store, 'tickets' | 'execution'>,
  workerRef: (ticketId: string) => string,
): WorkspacesView {
  const tickets = store.tickets.list()
    .filter(ticket => !!ticket.execution?.directory)
    .sort(newestFirst)
  const ticketIds = tickets.map(ticket => ticket.id)
  const runsByTicket = store.execution.listRunsForTickets(ticketIds)
  const hostedTicketIds = tickets.filter(ticket =>
    executorMeta(runsByTicket.get(ticket.id)?.at(-1)?.target).kind === 'hosted-agent',
  ).map(ticket => ticket.id)
  const attemptsByTicket = store.execution.listAttemptsForTickets(hostedTicketIds)

  const items: WorkspaceItem[] = []
  const counts = new Map<string, WorkspaceCategory>()

  for (const ticket of tickets) {
    const stage = ticketStage(ticket)
    const runs = runsByTicket.get(ticket.id) ?? []
    const latestRun = runs.at(-1)
    const executor = executorMeta(latestRun?.target)
    const sessions: WorkspaceSessionItem[] = []

    if (executor.kind === 'hosted-agent') {
      const attempts = (attemptsByTicket.get(ticket.id) ?? []).slice().reverse()
      const newestAttemptId = attempts[0]?.attemptId
      const targets = new Map(runs.map(run => [run.runId, run.target]))
      const assignmentsById = new Map(ticket.assignments.map(a => [a.id, a]))
      for (const attempt of attempts) {
        const { observation, startSpec } = attempt
        const exitMessage = observation.exit?.error?.message
        // Include persisted shutdown reasons from older hosts without rewriting their history.
        const hostStop = observation.exit?.kind === 'cancelled' &&
          ['Cancelled all active workers', 'dsh-superagent stopped', 'SuperAgent Studio stopped', 'AgentHost stopped']
            .includes(exitMessage ?? '')
        const target = startSpec?.target ?? targets.get(attempt.runId)
        // The remote start spec on this side contains the controller's directory, never the node's.
        const location = target && {
          executor: executorMeta(target),
          ...(target.placement === 'remote'
            ? { nodeId: target.nodeId, directory: typeof observation.workspaceDirectory === 'string' ? observation.workspaceDirectory : '' }
            : { directory: startSpec?.workspace?.directory ?? ticket.execution?.directory ?? '' }),
        }
        const asg = assignmentsById.get(attempt.scope.assignmentId)
        const isCurrent = attempt.attemptId === newestAttemptId
        let state = attempt.observation.state
        if (state === 'running' || state === 'starting') {
          if (!liveTicket(ticket)) {
            state = 'terminal'
          } else if (!isCurrent || asg?.state === 'ended') {
            state = attempt.observation.exit ? 'terminal' : 'idle'
          }
        }
        sessions.push({
          id: attempt.attemptId,
          kind: 'hosted-attempt',
          attemptNumber: attempt.attemptNumber,
          assignmentId: attempt.scope.assignmentId,
          state,
          nativeThreadId: attempt.observation.conversation?.nativeThreadId ?? '',
          createdAt: attempt.createdAt,
          ...(location ? { location } : {}),
          ...(hostStop ? { hostStop: observation.ownedWork === 'confirmed-stopped' && observation.state === 'terminal'
            ? 'confirmed' : 'unconfirmed' } : {}),
          ...(exitMessage ? { exitReason: exitMessage } : {}),
        })
      }
    } else {
      const ref = workerRef(ticket.id)
      const started = ticket.assignments.find(item => item.startedAt)
      if (ref || started) {
        const last = latestAssignment(ticket)
        sessions.push({
          id: ref || `worker-${ticket.id}`,
          kind: 'dsh-session',
          attemptNumber: ticket.assignments.length,
          assignmentId: last?.id ?? '',
          state: stage.stage === 'working' ? 'running' : liveTicket(ticket) ? 'idle' : 'terminal',
          nativeThreadId: ref || `worker-${ticket.id}`,
          createdAt: started?.startedAt ?? ticket.createdAt,
          ...(last?.endedReason ? { exitReason: last.endedReason } : {}),
        })
      }
    }

    const nodeId = latestRun?.target.placement === 'remote' ? latestRun.target.nodeId : undefined
    const latestSession = sessions.find(session => session.id === latestRun?.currentAttemptId)
    const directory = executor.placement === 'remote'
      ? latestSession?.location?.directory ?? ''
      : ticket.execution?.directory ?? ''

    items.push({
      ticketId: ticket.id,
      ticketTitle: ticket.title,
      directory,
      ...(nodeId ? { nodeId } : {}),
      worktreeName: ticket.execution?.name ?? '',
      state: liveTicket(ticket) ? 'open' : 'ended',
      ...stage,
      ...(ticket.ended ? { ended: ticket.ended } : {}),
      updatedAt: ticket.updatedAt,
      executor,
      sessions,
    })

    const catKey = `${executor.kind}:${executor.placement}:${executor.providerId}`
    const existing = counts.get(catKey)
    if (existing) existing.count++
    else counts.set(catKey, { key: catKey, ...executor, count: 1 })
  }

  return { items, categories: [...counts.values()] }
}
