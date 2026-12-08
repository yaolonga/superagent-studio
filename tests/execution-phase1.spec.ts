import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ExecutionService } from '../src/execution/application/execution-service.ts'
import type { ExecutionDriver } from '../src/execution/contracts/index.ts'
import type { Ticket, Assignment, AssessmentOutcome } from '../src/core/index.ts'

describe('Stage 1 execution boundary', () => {
  it('routes ExecutionService lifecycle and read ports to the configured ExecutionDriver', async () => {
    const prepare = vi.fn((ticket: Ticket) => ticket)
    const start = vi.fn()
    const deliver = vi.fn()
    const stop = vi.fn()
    const install = vi.fn()
    const resume = vi.fn()
    const activeCount = vi.fn(() => 2)
    const shutdown = vi.fn(async () => {})
    const dispose = vi.fn()

    const driver: ExecutionDriver<Ticket, Assignment, Extract<AssessmentOutcome, { kind: 'accept' }>> = {
      kind: 'embedded-dsh',
      reader: {
        inspect: async (_ctx, ticketId) => ({
          execution: { kind: 'embedded-dsh', sessionId: `worker-${ticketId}` },
          displayRef: { kind: 'dsh-session', id: `worker-${ticketId}` },
        }),
      },
      legacyReader: {
        readTranscriptIndex: async (_ctx, ticketId) => `index:${ticketId}`,
        readMessage: async (_ctx, ticketId, idx) => ({ ticketId, idx }),
        readModelRetry: () => ({ model_retry: { provider: 'mock', attempts: 1 } }),
        workerSessionRef: ticketId => `worker-${ticketId}`,
      },
      prepare, start, deliver, stop, install, resume, activeCount, shutdown, dispose,
    }

    const service = new ExecutionService(driver)
    expect(service.kind).toBe('embedded-dsh')
    expect(service.activeCount()).toBe(2)
    expect(service.workerRef('t1')).toBe('worker-t1')
    expect(await service.reader.inspect({ kind: 'control', subjectKey: 'master' }, 't1')).toEqual({
      execution: { kind: 'embedded-dsh', sessionId: 'worker-t1' },
      displayRef: { kind: 'dsh-session', id: 'worker-t1' },
    })
    expect(await service.legacyReader!.readTranscriptIndex({ kind: 'control', subjectKey: 'master' }, 't1')).toBe('index:t1')
    service.install()
    service.resume()
    await service.shutdown()
    service.dispose()
    expect(install).toHaveBeenCalledTimes(1)
    expect(resume).toHaveBeenCalledTimes(1)
    expect(shutdown).toHaveBeenCalledTimes(1)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('keeps control-plane views, resources, http, and formatting decoupled from DshExecutor', () => {
    const decoupled = [
      'src/app/cards.ts',
      'src/app/links.ts',
      'src/app/notices.ts',
      'src/app/resources.ts',
      'src/app/views/records.ts',
      'src/app/views/tickets.ts',
      'src/app/http.ts',
      'src/execution/contracts/index.ts',
    ]
    for (const rel of decoupled) {
      const content = readFileSync(join(process.cwd(), rel), 'utf8')
      expect(content, rel).not.toMatch(/executor\/dsh\.ts|DshExecutor|workerSessionId/)
    }
  })
})
