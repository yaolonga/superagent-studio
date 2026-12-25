import { listDir, management, readOverlay } from '../../infra/dsh-client.js'
import { PROJECTS, isPortListening } from '../../infra/exec.js'
import {
  type StudioAlertListener,
  type StudioCallbackListener,
  type StudioDispatchStore,
  defaultDispatchStore,
  handleStudioStreamEvent,
  provisionStudioSourceForProject,
  setStudioStreamHooks,
  signStudioPayload,
} from './dispatches.js'
import type { AssistantStore } from './store.js'

interface ProjectStreamWorker {
  projectId: string
  controller: AbortController
  retryMs: number
  timer: ReturnType<typeof setTimeout> | null
  stopped: boolean
}

export class StudioStreamManager {
  private readonly workers = new Map<string, ProjectStreamWorker>()
  private readonly initInFlight = new Set<string>()
  private reconcileTimer: ReturnType<typeof setInterval> | null = null
  private stopped = true

  constructor(
    private readonly assistantStore: AssistantStore,
    private readonly dispatchStore: StudioDispatchStore = defaultDispatchStore,
    private readonly onEvent?: StudioCallbackListener,
    private readonly onAlert?: StudioAlertListener,
  ) {}

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    setStudioStreamHooks({
      onEnabled: (projectId) => this.ensureProject(projectId),
      onDisabled: (projectId) => this.stopProject(projectId),
    })
    this.reconcile()
    this.reconcileTimer = setInterval(() => this.reconcile(), 10_000)
    this.reconcileTimer.unref?.()
  }

  stop(): void {
    this.stopped = true
    setStudioStreamHooks(null)
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer)
      this.reconcileTimer = null
    }
    for (const projectId of [...this.workers.keys()]) {
      this.stopProject(projectId)
    }
  }

  ensureProject(projectId: string): void {
    if (this.stopped) return
    if (this.workers.has(projectId)) return
    const worker: ProjectStreamWorker = {
      projectId,
      controller: new AbortController(),
      retryMs: 1_000,
      timer: null,
      stopped: false,
    }
    this.workers.set(projectId, worker)
    void this.connectLoop(worker)
  }

  stopProject(projectId: string): void {
    const worker = this.workers.get(projectId)
    if (!worker) return
    this.workers.delete(projectId)
    worker.stopped = true
    if (worker.timer) {
      clearTimeout(worker.timer)
      worker.timer = null
    }
    worker.controller.abort()
  }

  private reconcile(): void {
    if (this.stopped) return
    let activeProjects = new Set<string>()
    try {
      const dirs = listDir(PROJECTS).filter((entry) => entry.isDirectory())
      for (const entry of dirs) {
        const overlay = readOverlay(entry.name)
        const enabled = Boolean(overlay.sources?.studio)
        if (!enabled || !overlay.port || !isPortListening(overlay.port)) continue
        const keys = this.dispatchStore.getKeys(entry.name)
        if (!keys?.ingestSecret) continue
        if (keys.pendingInit && !this.initInFlight.has(entry.name)) {
          this.initInFlight.add(entry.name)
          void provisionStudioSourceForProject(entry.name, {
            dispatchStore: this.dispatchStore,
            requireAlreadyEnabled: true,
          })
            .catch(() => undefined)
            .finally(() => { this.initInFlight.delete(entry.name) })
        }
        activeProjects.add(entry.name)
        this.ensureProject(entry.name)
      }
    } catch {
      return
    }
    for (const projectId of [...this.workers.keys()]) {
      if (!activeProjects.has(projectId)) this.stopProject(projectId)
    }
  }

  private async connectLoop(worker: ProjectStreamWorker): Promise<void> {
    if (worker.stopped || this.stopped) return
    const startedAt = Date.now()
    const keys = this.dispatchStore.getKeys(worker.projectId)
    const overlay = readOverlay(worker.projectId)
    if (!keys?.ingestSecret || !overlay.port || !isPortListening(overlay.port)) {
      this.stopProject(worker.projectId)
      return
    }

    worker.controller = new AbortController()
    try {
      const client = await management(overlay.port)
      if (!client || worker.stopped || this.stopped) {
        this.scheduleReconnect(worker, Date.now() - startedAt)
        return
      }
      const afterSeq = keys.lastEventSeq ?? 0
      const timestamp = String(Date.now())
      const signature = signStudioPayload(keys.ingestSecret, timestamp, `STREAM:${afterSeq}`)
      const epochQuery = keys.streamEpoch ? `&epoch=${encodeURIComponent(keys.streamEpoch)}` : ''
      const response = await fetch(`${client.base}/orchestrator/sources/studio/stream?after=${afterSeq}${epochQuery}`, {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          'x-studio-timestamp': timestamp,
          'x-studio-signature': signature,
        },
        signal: worker.controller.signal,
      })
      if (!response.ok || !response.body) {
        if (response.status === 404 || response.status === 403) {
          this.scheduleReconnect(worker, 0, 15_000)
          return
        }
        this.scheduleReconnect(worker, Date.now() - startedAt)
        return
      }

      worker.retryMs = 1_000
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      while (!worker.stopped && !this.stopped) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let boundary = buffer.indexOf('\n\n')
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          await this.processSseBlock(worker.projectId, client.base, keys.ingestSecret, block)
          boundary = buffer.indexOf('\n\n')
        }
      }
    } catch (error) {
      if (worker.stopped || this.stopped) return
      const name = error instanceof Error ? error.name : ''
      if (name === 'AbortError') return
    }
    this.scheduleReconnect(worker, Date.now() - startedAt)
  }

  private async ackEvent(base: string, secret: string, epoch: string, seq: number): Promise<void> {
    if (!epoch || seq <= 0) return
    try {
      const rawBody = JSON.stringify({ epoch, seq })
      const timestamp = String(Date.now())
      const signature = signStudioPayload(secret, timestamp, rawBody)
      await fetch(`${base}/orchestrator/sources/studio/stream/ack`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-studio-timestamp': timestamp,
          'x-studio-signature': signature,
        },
        body: rawBody,
        signal: AbortSignal.timeout(5_000),
      })
    } catch {
      /* 确认失败不回滚已落盘消息，下次重连/后续确认会推进 ackedSeq */
    }
  }

  private async processSseBlock(projectId: string, base: string, secret: string, block: string): Promise<void> {
    const lines = block.split(/\r?\n/)
    let eventName = 'message'
    const dataLines: string[] = []
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
    if (!dataLines.length) return
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>
      if (eventName === 'stream_meta' || eventName === 'stream_reset') {
        const epoch = typeof parsed.epoch === 'string' ? parsed.epoch.trim() : ''
        if (epoch) {
          if (eventName === 'stream_reset') {
            this.dispatchStore.resetStreamCursor(projectId, epoch)
            this.assistantStore.appendAudit({
              conversationId: 'system',
              kind: 'system_alert',
              name: 'studio_stream_reset',
              projectId,
              summary: `检测到 ${projectId} 事件队列已重建（新 epoch=${epoch.slice(0, 8)}），已重置游标重新同步。`,
            })
          } else {
            const current = this.dispatchStore.getKeys(projectId)
            if (current?.streamEpoch !== epoch) {
              this.dispatchStore.setLastEventSeq(projectId, current?.lastEventSeq ?? 0, epoch)
            }
          }
        }
        return
      }
      if (eventName === 'stream_gap') {
        const expectedAfter = Number(parsed.expectedAfter ?? 0)
        const minSeq = Number(parsed.minSeq ?? 0)
        this.assistantStore.appendAudit({
          conversationId: 'system',
          kind: 'system_alert',
          name: 'studio_stream_gap',
          projectId,
          summary: `检测到 ${projectId} 事件序号缺口：期望 >${expectedAfter}，服务端最小可用序号为 ${minSeq}。`,
        })
        return
      }
      const outcome = handleStudioStreamEvent(
        projectId,
        parsed,
        this.assistantStore,
        this.dispatchStore,
        this.onEvent,
        this.onAlert,
      )
      const seq = typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) ? Math.floor(parsed.seq) : 0
      if (seq > 0 && (outcome.status === 200 || outcome.status === 404 || outcome.status === 410 || outcome.status === 403)) {
        const currentEpoch = this.dispatchStore.getKeys(projectId)?.streamEpoch
        this.dispatchStore.setLastEventSeq(projectId, seq, currentEpoch)
        if (currentEpoch) {
          await this.ackEvent(base, secret, currentEpoch, seq)
        }
      }
    } catch {
      /* ignore malformed SSE frame */
    }
  }

  private scheduleReconnect(worker: ProjectStreamWorker, ranMs: number, forcedMs?: number): void {
    if (worker.stopped || this.stopped) return
    const delay = forcedMs ?? (ranMs >= 30_000 ? 1_000 : Math.min(worker.retryMs * 2, 15_000))
    worker.retryMs = delay
    worker.timer = setTimeout(() => {
      worker.timer = null
      if (worker.stopped || this.stopped) return
      void this.connectLoop(worker)
    }, delay)
    worker.timer.unref?.()
  }
}
