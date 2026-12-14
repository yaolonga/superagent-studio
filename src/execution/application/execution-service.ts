/**
 * Application-layer ExecutionService implementing the domain `Executor` port and routing
 * per-ticket lifecycle and read operations across `EmbeddedDshDriver` and `HostedAgentDriver`
 * without ever silently migrating existing tickets when `settings().executor.driver` changes.
 */
import type { AssessmentOutcome, Assignment, Executor, Ticket } from '../../core/index.ts'
import type { Settings } from '../../policy.ts'
import type {
  ExecutionDriver,
  ExecutionReadContext,
  ExecutionReadPort,
  LegacyExecutionResourcePort,
} from '../contracts/index.ts'
import type { ExecutionLedgerStore } from './ledger.ts'
import { selectTicketExecutionRoute } from './route-policy.ts'

export type AcceptedOutcome = Extract<AssessmentOutcome, { kind: 'accept' }>

export type AnyExecutionDriver = ExecutionDriver<Ticket, Assignment, AcceptedOutcome>

export interface ExecutionServiceDeps {
  readonly embedded: AnyExecutionDriver
  readonly hosted?: AnyExecutionDriver
  readonly settings?: () => Settings
  readonly ledger?: Pick<ExecutionLedgerStore, 'listRunsForTicket'>
  readonly routeOfTicket?: (ticketId: string) => Ticket['executionRoute']
  readonly onRecover?: () => Promise<void>
  readonly onShutdown?: () => Promise<void>
}

/** Application-layer Executor port routing per-ticket lifecycle and reads between embedded DSH and hosted drivers. */
export class ExecutionService implements Executor {
  private readonly embedded: AnyExecutionDriver
  private readonly hosted?: AnyExecutionDriver
  private readonly settings?: () => Settings
  private readonly ledger?: Pick<ExecutionLedgerStore, 'listRunsForTicket'>
  private readonly routeOfTicket?: ExecutionServiceDeps['routeOfTicket']
  private readonly onRecover?: () => Promise<void>
  private readonly onShutdown?: () => Promise<void>
  private readonly pinned = new Map<string, AnyExecutionDriver['kind']>()
  private readonly selectedRoutes = new Map<string, NonNullable<Ticket['executionRoute']>>()
  readonly reader: ExecutionReadPort
  readonly legacyReader: LegacyExecutionResourcePort

  constructor(depsOrDriver: ExecutionServiceDeps | AnyExecutionDriver) {
    if ('kind' in depsOrDriver) {
      this.embedded = depsOrDriver
    } else {
      this.embedded = depsOrDriver.embedded
      this.hosted = depsOrDriver.hosted
      this.settings = depsOrDriver.settings
      this.ledger = depsOrDriver.ledger
      this.routeOfTicket = depsOrDriver.routeOfTicket
      this.onRecover = depsOrDriver.onRecover
      this.onShutdown = depsOrDriver.onShutdown
    }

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
    if (!this.hosted) return false
    if (this.ledger && this.ledger.listRunsForTicket(ticketId).length > 0) return true
    return this.pinned.get(ticketId) === 'hosted-agent'
  }

  /** Resolves the immutable driver assigned to an already-existing ticket. */
  driverForTicket(ticketId: string, ticket?: Ticket): AnyExecutionDriver {
    const route = ticket?.executionRoute ?? this.routeOfTicket?.(ticketId) ?? this.selectedRoutes.get(ticketId)
    if (route) return this.driverForRoute(route.kind)
    if (this.hosted && this.isHostedTicket(ticketId)) return this.hosted
    return this.embedded
  }

  private driverForRoute(kind: NonNullable<Ticket['executionRoute']>['kind']): AnyExecutionDriver {
    if (kind === 'hosted-agent') {
      if (this.hosted) return this.hosted
      if (this.embedded.kind === 'hosted-agent') return this.embedded
      throw new Error('EXECUTION_ROUTE_DRIVER_UNAVAILABLE: hosted-agent')
    }
    return this.embedded
  }

  private configuredDriver(): AnyExecutionDriver {
    const driver = this.settings?.().executor.driver
    if (this.hosted && driver && driver !== 'embedded-dsh') return this.hosted
    return this.embedded
  }

  private pinDriverForLaunch(ticket: Ticket): AnyExecutionDriver {
    if (ticket.executionRoute) {
      this.selectedRoutes.set(ticket.id, ticket.executionRoute)
      this.pinned.set(ticket.id, ticket.executionRoute.kind)
      return this.driverForRoute(ticket.executionRoute.kind)
    }
    if (this.isHostedTicket(ticket.id)) return this.hosted!
    // Existing tickets that already ran without an ExecutionRun must remain on embedded-dsh.
    if (ticket.assignments.length > 1 || ticket.assignments.some(a => a.state !== 'pending' || !!a.startedAt)) {
      this.pinned.set(ticket.id, 'embedded-dsh')
      return this.embedded
    }
    const existingPin = this.pinned.get(ticket.id)
    if (existingPin === 'hosted-agent' && this.hosted) return this.hosted
    if (existingPin === 'embedded-dsh') return this.embedded
    const chosen = this.configuredDriver()
    this.pinned.set(ticket.id, chosen.kind)
    return chosen
  }

  prepare(ticket: Ticket, outcome: AcceptedOutcome): Ticket {
    const route = this.settings
      ? selectTicketExecutionRoute(ticket, this.settings(), outcome.routeTargetId)
      : { targetId: this.embedded.kind, kind: this.embedded.kind, policyVersion: 'legacy', selectedBy: 'legacy' as const }
    this.selectedRoutes.set(ticket.id, route)
    this.pinned.set(ticket.id, route.kind)
    const routedTicket = { ...ticket, executionRoute: route }
    return this.driverForRoute(route.kind).prepare(routedTicket, outcome)
  }

  start(ticket: Ticket, assignment: Assignment): void {
    this.pinDriverForLaunch(ticket).start(ticket, assignment)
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
