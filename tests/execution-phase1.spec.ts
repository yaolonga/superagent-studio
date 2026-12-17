import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ExecutionService } from '../src/execution/application/execution-service.ts'
import { SettingsSchema } from '../src/policy.ts'
import { EmbeddedDshDriver } from '../src/execution/builtin-dsh/driver.ts'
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
        readTranscript: async () => ({ entries: [{ id: '0', at: '', role: 'assistant', text: 'ok' }] }),
        readPromptBindings: async () => [{ revision: '1' }],
        readPromptVersion: async (_ctx, revision) => ({ revision: String(revision), body: { revision: 1 } }),
      },
      legacyReader: {
        readTranscriptIndex: async (_ctx, ticketId) => `index:${ticketId}`,
        readMessage: async (_ctx, ticketId, idx) => ({ ticketId, idx }),
        readModelRetry: () => ({ model_retry: { provider: 'mock', attempts: 1 } }),
        workerSessionRef: ticketId => `worker-${ticketId}`,
      },
      prepare, start, deliver, stop, install, resume, activeCount, shutdown, dispose,
    }

    const service = new ExecutionService({ embedded: driver, settings: () => SettingsSchema.parse({}) })
    expect(service.kind).toBe('embedded-dsh')
    expect(service.activeCount()).toBe(2)
    expect(service.workerRef('t1')).toBe('worker-t1')
    expect(await service.reader.inspect({ kind: 'control', subjectKey: 'master' }, 't1')).toEqual({
      execution: { kind: 'embedded-dsh', sessionId: 'worker-t1' },
      displayRef: { kind: 'dsh-session', id: 'worker-t1' },
    })
    expect(await service.reader.readTranscript({ kind: 'control', subjectKey: 'master' }, 't1')).toEqual({
      entries: [{ id: '0', at: '', role: 'assistant', text: 'ok' }],
    })
    expect(await service.reader.readPromptBindings({ kind: 'control', subjectKey: 'master' }, 't1')).toEqual([{ revision: '1' }])
    expect(await service.reader.readPromptVersion({ kind: 'worker', subjectKey: 'worker-t1', ticketId: 't1' }, 'current')).toEqual({
      revision: 'current', body: { revision: 1 },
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

  it('keeps control-plane modules decoupled from src/executor and contracts pure', () => {
    const decoupled = [
      'src/app/cards.ts',
      'src/app/links.ts',
      'src/app/notices.ts',
      'src/app/resources.ts',
      'src/app/sessions.ts',
      'src/app/runtime.ts',
      'src/app/interaction/source-answer.ts',
      'src/app/views/records.ts',
      'src/app/views/tickets.ts',
      'src/app/views/threads.ts',
      'src/app/http.ts',
    ]
    for (const rel of decoupled) {
      const content = readFileSync(join(process.cwd(), rel), 'utf8')
      expect(content, rel).not.toMatch(/from\s+['"][^'"]*\/executor\/|DshExecutor|workerSessionId|ticketOfSession/)
    }

    for (const file of ['src/execution/contracts/index.ts', 'src/execution/contracts/hosted.ts']) {
      const contracts = readFileSync(join(process.cwd(), file), 'utf8')
      expect(contracts, file).not.toMatch(/from\s+['"](?!\.\/)/)
    }
  })

  it('EmbeddedDshDriver.readTranscript pairs assistant tool-call blocks with tool/result and separates reasoning', async () => {
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Fix bug #42' }] } },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'Checking failing test first' },
              { type: 'text', text: 'Running the test suite.' },
              { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"command":"npm test"}' },
            ],
          },
          stream: [],
        },
      },
      {
        type: 'tool/result',
        data: {
          turn: 1,
          step: 1,
          message: { role: 'tool', toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: '42 tests passed' }] },
        },
      },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const driver = new EmbeddedDshDriver({
      context: { sessionController: { inspect: vi.fn(async () => ({ events })) } } as never,
      store: { tickets: { get: () => undefined }, get: () => undefined } as never,
      sessions: { modelRetry: () => ({}), promptVersion: () => ({}), mayRead: () => true } as never,
      masterId: 'master',
      engine: {} as never,
      effects: { handle: vi.fn(), enqueue: vi.fn() } as never,
      health: {} as never,
      machine: {} as never,
      deployment: {} as never,
      lifetime: new AbortController().signal,
      prompts: {} as never,
      sources: {} as never,
      environment: () => [],
      sourceLink: async () => ({}),
      repliedTo: () => undefined,
      paused: () => false,
      closing: () => false,
    } as never)

    const page = await driver.reader.readTranscript({ kind: 'control', subjectKey: 'master' }, 't1')
    expect(page.entries.map(e => ({ role: e.role, kind: e.kind }))).toEqual([
      { role: 'system', kind: 'turn-start' },
      { role: 'user', kind: 'message' },
      { role: 'assistant', kind: 'reasoning' },
      { role: 'assistant', kind: 'message' },
      { role: 'tool', kind: 'tool' },
      { role: 'system', kind: 'turn-end' },
    ])
    expect(page.entries[4]!.tool).toMatchObject({
      callId: 'call-1',
      category: 'command',
      name: 'bash',
      summary: 'npm test',
      output: '42 tests passed',
      status: 'done',
    })
  })
})
