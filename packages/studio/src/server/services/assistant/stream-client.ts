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
    worker.controller = new AbortController()
    try {
      const keys = this.dispatchStore.getKeys(worker.projectId)
      const overlay = readOverlay(worker.projectId)
      if (!keys?.ingestSecret || !overlay.sources?.studio || !overlay.port || !isPortListening(overlay.port)) {
        this.stopProject(worker.projectId)
        return
      }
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

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      while (!worker.stopped && !this.stopped) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let boundary = buffer.indexOf('\n\n')
        while (boundary >= 0 && !worker.stopped && !this.stopped) {
          const block = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          await this.processSseBlock(worker.projectId, client.base, keys.ingestSecret, block)
          boundary = buffer.indexOf('\n\n')
        }
      }
    } catch {
      // 游标是累计确认。中途失败就断开，从上一个已提交序号重放整段尾部。
      if (worker.stopped || this.stopped) return
      console.warn('[assistant] 项目事件流中断，将从已保存的游标恢复', worker.projectId)
    } finally {
      worker.controller.abort()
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
    const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>
    const current = this.dispatchStore.getKeys(projectId)
    if (!current || current.ingestSecret !== secret) throw new Error('项目事件流配置已变更')
    const cursor = current.lastEventSeq ?? 0
    if (eventName === 'stream_meta' || eventName === 'stream_reset') {
      const epoch = typeof parsed.epoch === 'string' ? parsed.epoch.trim() : ''
      if (!epoch) throw new Error('项目事件流缺少队列标识')
      const reset = eventName === 'stream_reset' || Boolean(current.streamEpoch && current.streamEpoch !== epoch)
      if (reset) {
        this.assistantStore.appendAudit({
          conversationId: 'system', kind: 'system_alert', name: 'studio_stream_reset', projectId,
          summary: '检测到 ' + projectId + ' 事件队列已重建，重置游标重新同步。',
        })
        this.dispatchStore.resetStreamCursor(projectId, epoch)
      } else if (current.streamEpoch !== epoch) {
        this.dispatchStore.setLastEventSeq(projectId, cursor, epoch)
      }
      const after = reset ? 0 : cursor
      const minSeq = Number(parsed.minSeq)
      if (Number.isSafeInteger(minSeq) && minSeq > after + 1) {
        this.assistantStore.appendAudit({
          conversationId: 'system', kind: 'system_alert', name: 'studio_stream_gap', projectId,
          summary: '检测到 ' + projectId + ' 事件序号缺口，期望 ' + (after + 1) + '，最小可用序号为 ' + minSeq + '。',
        })
        this.dispatchStore.setLastEventSeq(projectId, minSeq - 1, epoch)
      }
      if (after > Number(parsed.ackedSeq ?? 0)) await this.ackEvent(base, secret, epoch, after)
      return
    }
    // 队列最小可用序号已在同一连接的 meta 中核对并审计。
    if (eventName === 'stream_gap') return
    const seq = parsed.seq
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0 || !current.streamEpoch) {
      throw new Error('无效的项目事件序号或队列标识')
    }
    if (seq <= cursor) return
    if (seq !== cursor + 1) throw new Error('项目事件序号不连续，等待重放')
    const outcome = await handleStudioStreamEvent(
      projectId, parsed, this.assistantStore, this.dispatchStore, this.onEvent, this.onAlert,
    )
    if (outcome.status !== 200) {
      if (![400, 403, 404, 410].includes(outcome.status)) throw new Error('项目事件处理失败')
      this.assistantStore.appendAudit({
        conversationId: 'system', kind: 'system_alert', name: 'studio_event_rejected', projectId,
        summary: '项目事件 ' + seq + ' 无法投递（' + outcome.status + '）：' + String(outcome.body.error),
      })
    }
    const latest = this.dispatchStore.getKeys(projectId)
    if (latest?.streamEpoch !== current.streamEpoch || latest.ingestSecret !== secret) throw new Error('项目事件流已变更')
    this.dispatchStore.setLastEventSeq(projectId, seq, current.streamEpoch)
    await this.ackEvent(base, secret, current.streamEpoch, seq)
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
