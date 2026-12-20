/**
 * Application-layer ExecutionService implementing the domain `Executor` port and routing
 * per-ticket lifecycle and read operations across `EmbeddedDshDriver` and `HostedAgentDriver`
 * using the Ticket's dispatch snapshot for its entire lifetime.
 */
import type { AssessmentOutcome, Assignment, Executor, Ticket } from '@superagent-studio/core'
import type { Settings } from '../../policy.ts'
import type {
  ExecutionDriver,
  ExecutionReadContext,
  ExecutionReadPort,
  LegacyExecutionResourcePort,
} from '@superagent-studio/contracts'
import type { ExecutionLedgerStore } from '@superagent-studio/agent-host/ledger'
import { routeTarget, selectTicketExecutionRoute } from './route-policy.ts'
import type { RouteInventory } from './route-inventory.ts'

export type AcceptedOutcome = Extract<AssessmentOutcome, { kind: 'accept' }>

export type AnyExecutionDriver = ExecutionDriver<Ticket, Assignment, AcceptedOutcome>

export interface ExecutionServiceDeps {
  readonly embedded: AnyExecutionDriver
  readonly hosted?: AnyExecutionDriver
  readonly settings: () => Settings
  readonly routeInventory?: RouteInventory
  readonly ledger?: Pick<ExecutionLedgerStore, 'listRunsForTicket'>
  readonly routeOfTicket?: (ticketId: string) => Ticket['executionRoute']
  readonly onRecover?: () => Promise<void>
  readonly onShutdown?: () => Promise<void>
}

/** Application-layer Executor port routing per-ticket lifecycle and reads between embedded DSH and hosted drivers. */
export class ExecutionService implements Executor {
  private readonly embedded: AnyExecutionDriver
  private readonly hosted?: AnyExecutionDriver
  private readonly settings: () => Settings
  private readonly routeInventory?: RouteInventory
  private readonly ledger?: Pick<ExecutionLedgerStore, 'listRunsForTicket'>
  private readonly routeOfTicket?: ExecutionServiceDeps['routeOfTicket']
  private readonly onRecover?: () => Promise<void>
  private readonly onShutdown?: () => Promise<void>
  private readonly selectedRoutes = new Map<string, NonNullable<Ticket['executionRoute']>>()
  readonly reader: ExecutionReadPort
  readonly legacyReader: LegacyExecutionResourcePort

  constructor(deps: ExecutionServiceDeps) {
    this.embedded = deps.embedded
    this.hosted = deps.hosted
    this.settings = deps.settings
    this.routeInventory = deps.routeInventory
    this.ledger = deps.ledger
    this.routeOfTicket = deps.routeOfTicket
    this.onRecover = deps.onRecover
    this.onShutdown = deps.onShutdown

    this.reader = {
      inspect: (context, ticketId) => this.driverForTicket(ticketId).reader.inspect(context, ticketId),
      readTranscript: (context, ticketId, cursor) => this.driverForTicket(ticketId).reader.readTranscript(context, ticketId, cursor),
      readPromptBindings: (context, ticketId) => this.driverForTicket(ticketId).reader.readPromptBindings(context, ticketId),
      readPromptVersion: (context: ExecutionReadContext, revision: 'current' | string) => {
        const driver = context.kind === 'worker' ? this.driverForTicket(context.ticketId) : this.configuredDriver()
        return driver.reader.readPromptVersion(context, revision)
      },
    }

    this.legacyReader = {
      readTranscriptIndex: (context, ticketId) => {
        const legacy = this.driverForTicket(ticketId).legacyReader
        return legacy ? legacy.readTranscriptIndex(context, ticketId) : Promise.resolve('')
      },
      readMessage: (context, ticketId, legacyIndex) => {
        const legacy = this.driverForTicket(ticketId).legacyReader
        if (!legacy) throw new Error('Legacy message resource is unavailable for this execution driver')
        return legacy.readMessage(context, ticketId, legacyIndex)
      },
      readModelRetry: (context, ticketId) => {
        const legacy = ticketId ? this.driverForTicket(ticketId).legacyReader : this.embedded.legacyReader
        return legacy ? legacy.readModelRetry(context, ticketId) : {}
      },
      workerSessionRef: ticketId => this.driverForTicket(ticketId).legacyReader?.workerSessionRef(ticketId) ?? '',
    }
  }

  get kind(): AnyExecutionDriver['kind'] {
    return this.configuredDriver().kind
  }

  /** Returns `true` when `ticketId` is pinned to the hosted-agent driver via recorded ExecutionRun state. */
  isHostedTicket(ticketId: string): boolean {
    const route = this.routeOfTicket?.(ticketId) ?? this.selectedRoutes.get(ticketId)
    if (route) return route.kind === 'hosted-agent'
    return !!this.ledger?.listRunsForTicket(ticketId).length
  }

  /** Resolves the immutable driver assigned to an already-existing ticket. */
  driverForTicket(ticketId: string, ticket?: Ticket): AnyExecutionDriver {
    return this.driverForRoute(ticket?.executionRoute?.kind ?? (this.isHostedTicket(ticketId) ? 'hosted-agent' : 'embedded-dsh'))
  }

  private driverForRoute(kind: NonNullable<Ticket['executionRoute']>['kind']): AnyExecutionDriver {
    if (kind === 'hosted-agent') {
      if (this.hosted) return this.hosted
      throw new Error('EXECUTION_ROUTE_DRIVER_UNAVAILABLE: hosted-agent')
    }
    return this.embedded
  }

  private configuredDriver(): AnyExecutionDriver {
    return this.driverForRoute(routeTarget(this.settings().executor.routing).kind)
  }

  prepare(ticket: Ticket, outcome: AcceptedOutcome): Ticket {
    const route = selectTicketExecutionRoute(ticket, this.settings(), outcome.routeDecision, this.routeInventory)
    const routedTicket = { ...ticket, executionRoute: route }
    const prepared = this.driverForRoute(route.kind).prepare(routedTicket, outcome)
    if (!this.routeOfTicket) this.selectedRoutes.set(ticket.id, route)
    return prepared
  }

  start(ticket: Ticket, assignment: Assignment): void {
    this.driverForTicket(ticket.id, ticket).start(ticket, assignment)
  }

  deliver(ticket: Ticket, assignment: Assignment): void {
    this.driverForTicket(ticket.id, ticket).deliver(ticket, assignment)
  }

  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.driverForTicket(ticket.id, ticket).stop(ticket, assignment, reason)
  }

  install(): void {
    this.embedded.install()
    this.hosted?.install()
  }

  /** Recovers durably accepted host commands and reconciles interrupted executing commands prior to `resume()`. */
  async recover(): Promise<void> {
    await this.onRecover?.()
  }

  async resume(): Promise<void> {
    this.embedded.resume()
    await this.hosted?.resume()
  }

  activeCount(): number {
    return this.embedded.activeCount() + (this.hosted?.activeCount() ?? 0)
  }

  async cancelWorkers(): Promise<void> {
    await Promise.allSettled([
      (this.embedded as { cancelWorkers?: () => Promise<void> }).cancelWorkers?.() ?? Promise.resolve(),
      (this.hosted as { cancelWorkers?: () => Promise<void> } | undefined)?.cancelWorkers?.() ?? Promise.resolve(),
    ])
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([
      this.embedded.shutdown(),
      this.hosted?.shutdown() ?? Promise.resolve(),
      this.onShutdown?.() ?? Promise.resolve(),
    ])
  }

  dispose(): void {
    this.embedded.dispose()
    this.hosted?.dispose()
  }

  workerRef(ticketId: string): string {
    return this.driverForTicket(ticketId).legacyReader?.workerSessionRef(ticketId) ?? ''
  }

  /** Reads a specific hosted attempt's transcript when supported by the ticket's driver, falling back to the ticket transcript. */
  async readAttemptTranscript(context: ExecutionReadContext, ticketId: string, attemptId: string | undefined, cursor?: string) {
    const driver = this.driverForTicket(ticketId)
    if (attemptId && driver.readAttemptTranscript) return driver.readAttemptTranscript(ticketId, attemptId, cursor)
    return driver.reader.readTranscript(context, ticketId, cursor)
  }
}
