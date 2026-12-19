/** Directly monitors the main orchestrator Session for unexpected stop/disposal, turn error/timeout, or silent stall. */
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { HealthEntry } from '../infra/health.ts'
import type { WatchdogFinding } from './watchdog/incidents.ts'

export const DEFAULT_MASTER_STALL_MS = 10 * 60_000

export interface MasterSessionMonitorHost {
  readonly masterId: string
  readonly health: HealthEntry
  readonly getAgent: (id: SessionId) => Agent | undefined
  readonly closing: () => boolean
  readonly paused: () => boolean
  readonly now?: () => number
  readonly stallThresholdMs?: number
}

interface MasterErrorRecord {
  readonly at: string
  readonly turn: number
  readonly step: number
  readonly message: string
}

export interface MasterSessionSnapshot {
  readonly state: 'ready' | 'stopped' | 'error' | 'stalled'
  readonly agentStatus: AgentStatus | 'missing'
  readonly detail: string
  readonly at: string
  readonly pendingInbox: number
}

function sanitizeError(error: unknown): string {
  const raw = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string'
        ? (error as { message: string }).message
        : String(error ?? '未知错误')
  const compact = raw.replace(/\s+/g, ' ').trim()
  return (compact || '未知错误').slice(0, 240)
}

/**
 * Observes the main Session's lifecycle and activity stream so an unexpected disposal,
 * LLM timeout / turn failure, or prolonged silent stall surfaces immediately on HealthBoard
 * and in Watchdog findings without depending on the main Session itself to process alerts.
 */
export class MasterSessionMonitor {
  private readonly now: () => number
  private readonly stallThresholdMs: number
  private initialized = false
  private disposedAt?: string
  private lastError?: MasterErrorRecord
  private runningSince?: number
  private lastActivityAt: number

  constructor(private readonly host: MasterSessionMonitorHost) {
    this.now = host.now ?? (() => Date.now())
    this.stallThresholdMs = host.stallThresholdMs ?? DEFAULT_MASTER_STALL_MS
    this.lastActivityAt = this.now()
  }

  /** Marks startup complete once `sessions.ensure(masterId)` has succeeded. */
  markInitialized(): void {
    this.initialized = true
    const agent = this.host.getAgent(this.host.masterId as SessionId)
    const nowMs = this.now()
    this.lastActivityAt = nowMs
    if (agent) {
      this.disposedAt = undefined
      this.runningSince = agent.status === 'running' ? nowMs : undefined
    }
    this.refresh()
  }

  onCreated(agent: Agent): void {
    if (agent.id !== this.host.masterId) return
    const nowMs = this.now()
    this.initialized = true
    this.disposedAt = undefined
    this.lastActivityAt = nowMs
    this.runningSince = agent.status === 'running' ? nowMs : undefined
    this.refresh()
  }

  onDisposed(agent: Agent): void {
    if (agent.id !== this.host.masterId || this.host.closing()) return
    this.disposedAt = new Date(this.now()).toISOString()
    this.runningSince = undefined
    this.refresh()
  }

  onStatus(agent: Agent, status: AgentStatus): void {
    if (agent.id !== this.host.masterId) return
    const nowMs = this.now()
    this.lastActivityAt = nowMs
    this.disposedAt = undefined
    this.runningSince = status === 'running' ? (this.runningSince ?? nowMs) : undefined
    // Deliberately keep `lastError` when flipping back to `idle` right after an errored/timed-out turn.
    this.refresh()
  }

  onError(agent: Agent, turn: number, step: number, error: unknown): void {
    if (agent.id !== this.host.masterId || this.host.closing()) return
    const nowMs = this.now()
    this.lastActivityAt = nowMs
    this.lastError = {
      at: new Date(nowMs).toISOString(),
      turn,
      step,
      message: sanitizeError(error),
    }
    this.refresh()
  }

  onSessionEvent(sessionId: string, event: { type: string; data?: unknown }): void {
    if (sessionId !== this.host.masterId) return
    const nowMs = this.now()
    this.lastActivityAt = nowMs
    if (!this.lastError) return
    const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : undefined
    const turn = typeof data?.turn === 'number' ? data.turn : undefined
    // Clear prior error only once a subsequent turn actually produces output or completes cleanly.
    if ((event.type === 'assistant/message' && data?.interrupted !== true) || event.type === 'turn/end') {
      if (turn === undefined || turn > this.lastError.turn) {
        this.lastError = undefined
        this.refresh()
      }
    }
  }

  onStreamActivity(agent: Agent): void {
    if (agent.id !== this.host.masterId) return
    this.lastActivityAt = this.now()
  }

  /** Called after explicit operator recovery (re-ensure / cancel stuck turn). */
  markRecovered(): void {
    const nowMs = this.now()
    this.initialized = true
    this.disposedAt = undefined
    this.lastError = undefined
    this.lastActivityAt = nowMs
    const agent = this.host.getAgent(this.host.masterId as SessionId)
    this.runningSince = agent?.status === 'running' ? nowMs : undefined
    this.refresh()
  }

  snapshot(nowMs = this.now(), stallMs = this.stallThresholdMs): MasterSessionSnapshot {
    const at = new Date(nowMs).toISOString()
    if (!this.initialized || this.host.closing()) {
      return { state: 'ready', agentStatus: 'missing', detail: '主 Session 初始化中', at, pendingInbox: 0 }
    }
    const agent = this.host.getAgent(this.host.masterId as SessionId)
    if (!agent) {
      const since = this.disposedAt ?? at
      return {
        state: 'stopped',
        agentStatus: 'missing',
        detail: `主 Session 已停止或被关闭（${since}），请点击恢复或检查运行日志。`,
        at: since,
        pendingInbox: 0,
      }
    }
    const pendingInbox = (agent.inbox?.nextTurn?.length ?? 0) + (agent.inbox?.nextStep?.length ?? 0)
    if (this.lastError) {
      return {
        state: 'error',
        agentStatus: agent.status,
        detail: `主 Session 因异常或超时已停止（turn #${this.lastError.turn}）：${this.lastError.message}`,
        at: this.lastError.at,
        pendingInbox,
      }
    }
    if (agent.status === 'running') {
      const silentMs = Math.max(0, nowMs - this.lastActivityAt)
      if (silentMs >= stallMs) {
        const mins = Math.max(1, Math.round(silentMs / 60_000))
        return {
          state: 'stalled',
          agentStatus: 'running',
          detail: `主 Session 已持续 ${mins} 分钟无响应，可能卡死或模型请求超时。`,
          at,
          pendingInbox,
        }
      }
    }
    return {
      state: 'ready',
      agentStatus: agent.status,
      detail: agent.status === 'running' ? '主 Session 正在处理中' : '主 Session 运行正常',
      at,
      pendingInbox,
    }
  }

  /** Syncs current snapshot into HealthBoard (`health.master`). */
  refresh(nowMs = this.now()): MasterSessionSnapshot {
    const snap = this.snapshot(nowMs)
    if (this.host.paused() && snap.state === 'ready') {
      this.host.health.set({ state: 'ready', detail: snap.detail, at: snap.at })
      return snap
    }
    this.host.health.set(
      snap.state === 'ready'
        ? { state: 'ready', detail: snap.detail, at: snap.at }
        : { state: 'error', detail: snap.detail, at: snap.at },
    )
    return snap
  }

  /** Returns Watchdog findings when the main Session is stopped, errored, or silently stalled. */
  findings(nowMs = this.now(), stallMs = this.stallThresholdMs): WatchdogFinding[] {
    const snap = this.refresh(nowMs)
    if (snap.state === 'stopped') {
      return [{
        key: `master_stopped:disposed:${this.disposedAt ?? 'missing'}`,
        kind: 'master_stopped',
        detail: snap.detail,
      }]
    }
    if (snap.state === 'error' && this.lastError) {
      return [{
        key: `master_stopped:error:${this.lastError.at}`,
        kind: 'master_stopped',
        detail: snap.detail,
      }]
    }
    if (snap.state === 'stalled') {
      return [{
        key: `master_stalled:running:${this.runningSince ?? this.lastActivityAt}`,
        kind: 'master_stalled',
        detail: snap.detail,
      }]
    }
    return []
  }
}
