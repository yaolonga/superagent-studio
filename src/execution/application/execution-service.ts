/** Application-layer ExecutionService implementing the domain `Executor` port and routing lifecycle/read operations to the active driver. */
import type { AssessmentOutcome, Assignment, Executor, Ticket } from '../../core/index.ts'
import type { ExecutionDriver, ExecutionReadPort, LegacyExecutionResourcePort } from '../contracts/index.ts'

export type AcceptedOutcome = Extract<AssessmentOutcome, { kind: 'accept' }>

export class ExecutionService implements Executor {
  constructor(private readonly driver: ExecutionDriver<Ticket, Assignment, AcceptedOutcome>) {}

  get kind(): ExecutionDriver<Ticket, Assignment, AcceptedOutcome>['kind'] {
    return this.driver.kind
  }

  get reader(): ExecutionReadPort {
    return this.driver.reader
  }

  get legacyReader(): LegacyExecutionResourcePort | undefined {
    return this.driver.legacyReader
  }

  prepare(ticket: Ticket, outcome: AcceptedOutcome): Ticket {
    return this.driver.prepare(ticket, outcome)
  }

  start(ticket: Ticket, assignment: Assignment): void {
    this.driver.start(ticket, assignment)
  }

  deliver(ticket: Ticket, assignment: Assignment): void {
    this.driver.deliver(ticket, assignment)
  }

  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.driver.stop(ticket, assignment, reason)
  }

  install(): void {
    this.driver.install()
  }

  resume(): void {
    this.driver.resume()
  }

  activeCount(): number {
    return this.driver.activeCount()
  }

  cancelWorkers(): Promise<void> {
    return (this.driver as { cancelWorkers?: () => Promise<void> }).cancelWorkers?.() ?? Promise.resolve()
  }

  shutdown(): Promise<void> {
    return this.driver.shutdown()
  }

  dispose(): void {
    this.driver.dispose()
  }

  workerRef(ticketId: string): string {
    return this.driver.legacyReader?.workerSessionRef(ticketId) ?? ''
  }
}
