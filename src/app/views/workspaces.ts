/** Workspace and worker-session projections grouped by repository worktree and execution driver. */
import { latestAssignment, liveTicket, ticketStage, type Ticket, type TicketStage } from '../../core/index.ts'
import type { Placement } from '../../execution/contracts/hosted.ts'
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
  exitReason?: string
}

export type WorkspaceItem = {
  ticketId: string
  ticketTitle: string
  directory: string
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
  const runs = store.execution.listRunsForTicket(ticketId)
  const latestRun = runs.at(-1)
  if (!latestRun) return { kind: 'embedded-dsh', providerId: 'dsh', placement: 'local' }
  return {
    kind: 'hosted-agent',
    providerId: latestRun.target.providerId,
    placement: latestRun.target.placement,
  }
}

export function workspacesView(
  store: Pick<Store, 'tickets' | 'execution'>,
  workerRef: (ticketId: string) => string,
  remoteStateDir?: (nodeId: string) => string | undefined,
): WorkspacesView {
  const tickets = store.tickets.list()
    .filter(ticket => !!ticket.execution?.directory)
    .sort(newestFirst)

  const items: WorkspaceItem[] = []
  const counts = new Map<string, WorkspaceCategory>()

  for (const ticket of tickets) {
    const stage = ticketStage(ticket)
    const executor = ticketExecutorMeta(store, ticket.id)
    const sessions: WorkspaceSessionItem[] = []

    if (executor.kind === 'hosted-agent') {
      const attempts = store.execution.listAttemptsForTicket(ticket.id).slice().reverse()
      const newestAttemptId = attempts[0]?.attemptId
      const assignmentsById = new Map(ticket.assignments.map(a => [a.id, a]))
      for (const attempt of attempts) {
        const exitMessage = attempt.observation.exit?.error?.message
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

    const latestRun = store.execution.listRunsForTicket(ticket.id).at(-1)
    let displayDir = ticket.execution?.directory ?? ''
    if (latestRun?.target.placement === 'remote' && latestRun.target.nodeId) {
      const nodeState = remoteStateDir?.(latestRun.target.nodeId)
      const folder = ticket.execution?.name || `ticket-${ticket.id.slice(0, 12)}`
      if (nodeState) {
        const sep = nodeState.includes('\\') ? '\\' : '/'
        const base = nodeState.replace(/[\\/]+$/, '')
        displayDir = `[${latestRun.target.nodeId}] ${base}${sep}work${sep}${latestRun.scope.profileId}${sep}${folder}`
      } else {
        displayDir = `[${latestRun.target.nodeId}] ${displayDir}`
      }
    }

    items.push({
      ticketId: ticket.id,
      ticketTitle: ticket.title,
      directory: displayDir,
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
