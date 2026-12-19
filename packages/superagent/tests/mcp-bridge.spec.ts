import { afterEach, describe, expect, it, vi } from 'vitest'
import { startMcpBridge } from '../src/execution/agent-host/mcp-bridge.ts'
import type { AttemptRef, ControlResponse } from '../src/execution/contracts/hosted.ts'

describe('hosted MCP HTTP bridge cancellation', () => {
  const bridges: Array<Awaited<ReturnType<typeof startMcpBridge>>> = []
  afterEach(async () => {
    await Promise.all(bridges.splice(0).map(bridge => bridge.close()))
  })

  const ref: AttemptRef = {
    scope: { profileId: 'default', ticketId: 'ticket-mcp', assignmentId: 'assignment-mcp' },
    runId: 'run-mcp',
    attemptId: 'attempt-mcp',
    attemptNumber: 1,
    fence: 1,
  }

  it('rejects an aborted bridge startup', async () => {
    const controller = new AbortController()
    const pending = startMcpBridge(ref, [], vi.fn(), 1000, controller.signal)
    controller.abort(new Error('startup cancelled'))
    await expect(pending).rejects.toThrow('startup cancelled')
  })

  it('does not abort a normal tool call when the incoming request body completes', async () => {
    let signalAborted = false
    const bridge = await startMcpBridge(ref, [], async (_controlRequest, signal): Promise<ControlResponse> => {
      await new Promise(resolve => setTimeout(resolve, 25))
      signalAborted = signal.aborted
      return { callId: 'call-mcp', state: 'ok', result: { accepted: true } }
    })
    bridges.push(bridge)

    const response = await fetch(bridge.env.DSH_WORKER_MCP_URL!, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.env.DSH_WORKER_MCP_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ callId: 'call-mcp', name: 'orchestrator_read', arguments: {} }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ callId: 'call-mcp', state: 'ok', result: { accepted: true } })
    expect(signalAborted).toBe(false)
  })

  it('aborts a tool call when the MCP client disconnects before the response', async () => {
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    let observedAbort = false
    const bridge = await startMcpBridge(ref, [], async (_controlRequest, signal): Promise<ControlResponse> => {
      markStarted()
      return await new Promise(resolve => {
        signal.addEventListener('abort', () => {
          observedAbort = true
          resolve({ callId: 'call-mcp', state: 'cancelled', error: { code: 'CALL_ABORTED', message: 'Client disconnected', phase: 'tool', retryable: false } })
        }, { once: true })
      })
    })
    bridges.push(bridge)
    const controller = new AbortController()
    const pending = fetch(bridge.env.DSH_WORKER_MCP_URL!, {
      method: 'POST',
      signal: controller.signal,
      headers: { authorization: `Bearer ${bridge.env.DSH_WORKER_MCP_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ callId: 'call-mcp', name: 'orchestrator_read', arguments: {} }),
    })

    await started
    controller.abort()
    await expect(pending).rejects.toThrow()
    await vi.waitFor(() => expect(observedAbort).toBe(true), { timeout: 1000 })
  })
})
