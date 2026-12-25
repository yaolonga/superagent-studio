import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Runtime } from '../src/app/runtime.ts'
import { Sessions, type SessionsHost } from '../src/app/sessions.ts'

it('releases session event subscriptions before a replacement runtime uses the same DSH Context', () => {
  const context = new Context()
  context.reflect.provide('agents', new Map())
  const install = () => {
    const onStreamActivity = vi.fn()
    const sessions = new Sessions({ context, effects: { handle: () => {} }, masterMonitor: { onStreamActivity } } as unknown as SessionsHost)
    sessions.install()
    sessions.install()
    return { sessions, onStreamActivity }
  }
  const emit = () => context.emit('agent/assistant-stream', { agent: { id: 'fixture' } } as never)
  const first = install()
  emit()
  first.sessions.dispose()
  first.sessions.dispose()
  first.sessions.install()
  const next = install()
  try {
    emit()
    expect(first.onStreamActivity).toHaveBeenCalledOnce()
    expect(next.onStreamActivity).toHaveBeenCalledOnce()
  } finally { next.sessions.dispose() }
})

it.each(['idle', 'shutdown', 'during-ensure', 'stalled', 'next-turn'])('releases the master recovery timer and respects shutdown: %s', async mode => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const controller = new AbortController()
    const timeout = mode === 'stalled' || mode === 'next-turn'
    const agent = { status: 'running', cancel: vi.fn(), whenIdle: () => mode === 'shutdown' || timeout ? new Promise<void>(() => {}) : Promise.resolve() }
    const ensure = vi.fn(async () => {
      if (mode === 'during-ensure') controller.abort()
      return { status: mode === 'next-turn' ? 'running' : 'idle' }
    })
    const tick = vi.fn(), markRecovered = vi.fn()
    const runtime = { closing: () => controller.signal.aborted, lifetime: controller.signal, machine: { stateDir: '' },
      ctx: { agents: { get: () => agent } }, sessions: { ensure },
      masterMonitor: { markRecovered, snapshot: () => ({ state: mode === 'stalled' ? 'stalled' : 'ready' }) },
      passes: { request: vi.fn() }, watchdog: { tick } } as unknown as Runtime
    const recovery = Runtime.prototype.recoverMasterSession.call(runtime)
    if (mode === 'shutdown') controller.abort()
    if (timeout) vi.advanceTimersByTime(3000)
    const success = mode === 'idle' || mode === 'next-turn'
    if (success) await expect(recovery).resolves.toMatchObject({ recovered: true })
    else await expect(recovery).rejects.toThrow(mode === 'stalled' ? '未能确认恢复' : 'Orchestrator is stopping')
    expect(ensure).toHaveBeenCalledTimes(mode === 'shutdown' || mode === 'stalled' ? 0 : 1)
    expect(markRecovered).toHaveBeenCalledTimes(success ? 1 : 0)
    expect(tick).toHaveBeenCalledTimes(success ? 1 : 0)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})
