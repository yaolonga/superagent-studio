import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { PATHS } from '../../../infra/exec.js'
import { IS_WIN_HOST, WSL_INFO, rtExists, rtMkdir, rtReadText, rtRemoveFileSync, rtWriteText, toHostPath } from '../../../infra/runtime.js'

const DEFAULT_HOST_ASSISTANT_DIR = join(homedir(), '.superagent-studio', 'assistant')
const MAX_KEPT_SENT_ITEMS = 200
const DEFAULT_MAX_ATTEMPTS = 5
const RETRY_BACKOFF_MS = [5_000, 15_000, 45_000, 120_000, 300_000]

export type NotificationStatus = 'pending' | 'sending' | 'sent' | 'retrying' | 'failed'

export interface NotificationOutboxItem {
  id: string
  kind: 'dispatch_callback' | 'system_alert'
  projectId: string
  ticketId?: string
  eventKind: string
  category?: string
  dispatchId?: string
  incidentId?: string
  level?: number
  messageId: string
  text: string
  status: NotificationStatus
  attempts: number
  maxAttempts: number
  nextAttemptAt: string
  lastError?: string
  createdAt: string
  updatedAt: string
}

export type NotificationDeliveryResult = 'sent' | 'failed' | 'skipped'

export interface NotificationOutboxOptions {
  baseDir?: string
  useRuntimeStorage?: boolean
  now?: () => number
  maxAttempts?: number
  deliver?: (item: NotificationOutboxItem) => Promise<NotificationDeliveryResult>
}

export class NotificationOutbox {
  private readonly useRuntime: boolean
  private readonly baseDir: string
  private readonly filePath: string
  private readonly now: () => number
  private readonly maxAttempts: number
  private deliverFn?: (item: NotificationOutboxItem) => Promise<NotificationDeliveryResult>
  private timer: ReturnType<typeof setInterval> | null = null
  private draining = false
  private stopped = true

  constructor(options: NotificationOutboxOptions = {}) {
    this.useRuntime = options.useRuntimeStorage ?? (!IS_WIN_HOST || WSL_INFO.available)
    this.baseDir = options.baseDir ?? (this.useRuntime ? posix.join(PATHS.state, 'assistant') : DEFAULT_HOST_ASSISTANT_DIR)
    this.filePath = this.useRuntime
      ? posix.join(this.baseDir, 'notification-outbox.json')
      : join(this.baseDir, 'notification-outbox.json')
    this.now = options.now ?? (() => Date.now())
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    this.deliverFn = options.deliver
  }

  setDeliverer(fn: (item: NotificationOutboxItem) => Promise<NotificationDeliveryResult>): void {
    this.deliverFn = fn
  }

  private ensureDir(): void {
    if (this.useRuntime) rtMkdir(this.baseDir)
    else mkdirSync(this.baseDir, { recursive: true })
  }

  private readAll(): Record<string, NotificationOutboxItem> {
    try {
      const raw = this.useRuntime
        ? (rtExists(this.filePath) ? rtReadText(this.filePath) : null)
        : (existsSync(this.filePath) ? readFileSync(this.filePath, 'utf8') : null)
      if (!raw) return {}
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, NotificationOutboxItem>)
        : {}
    } catch {
      return {}
    }
  }

  private writeAll(map: Record<string, NotificationOutboxItem>): void {
    this.ensureDir()
    const entries = Object.entries(map)
    const active: Array<[string, NotificationOutboxItem]> = []
    const sent: Array<[string, NotificationOutboxItem]> = []
    for (const pair of entries) {
      if (pair[1].status === 'sent') sent.push(pair)
      else active.push(pair)
    }
    sent.sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt))
    const pruned = Object.fromEntries([...active, ...sent.slice(0, MAX_KEPT_SENT_ITEMS)])
    const content = `${JSON.stringify(pruned, null, 2)}\n`
    const temp = `${this.filePath}.${randomUUID()}.tmp`
    if (this.useRuntime) {
      try {
        rtWriteText(temp, content, 0o600)
        renameSync(toHostPath(temp), toHostPath(this.filePath))
      } finally {
        rtRemoveFileSync(temp)
      }
    } else {
      mkdirSync(dirname(this.filePath), { recursive: true })
      try {
        writeFileSync(temp, content, { mode: 0o600 })
        renameSync(temp, this.filePath)
      } finally {
        try {
          if (existsSync(temp)) unlinkSync(temp)
        } catch {
          /* ignore */
        }
      }
    }
  }

  enqueue(input: {
    id: string
    kind: 'dispatch_callback' | 'system_alert'
    projectId: string
    ticketId?: string
    eventKind: string
    category?: string
    dispatchId?: string
    incidentId?: string
    level?: number
    messageId: string
    text: string
  }): { created: boolean; item: NotificationOutboxItem } {
    const map = this.readAll()
    const existing = map[input.id]
    if (existing) return { created: false, item: existing }
    const nowIso = new Date(this.now()).toISOString()
    const item: NotificationOutboxItem = {
      ...input,
      status: 'pending',
      attempts: 0,
      maxAttempts: this.maxAttempts,
      nextAttemptAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    map[input.id] = item
    this.writeAll(map)
    if (!this.stopped) {
      void this.drainOnce()
    }
    return { created: true, item }
  }

  list(): NotificationOutboxItem[] {
    return Object.values(this.readAll()).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  }

  get(id: string): NotificationOutboxItem | null {
    return this.readAll()[id] ?? null
  }

  retry(id: string): NotificationOutboxItem | null {
    const map = this.readAll()
    const item = map[id]
    if (!item) return null
    const nowIso = new Date(this.now()).toISOString()
    const updated: NotificationOutboxItem = {
      ...item,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: nowIso,
      lastError: undefined,
      updatedAt: nowIso,
    }
    map[id] = updated
    this.writeAll(map)
    if (!this.stopped) {
      void this.drainOnce()
    }
    return updated
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    // 进程重启时把遗留的 sending 状态恢复为 retrying，防止永久卡死。
    const map = this.readAll()
    let recovered = false
    const nowIso = new Date(this.now()).toISOString()
    for (const item of Object.values(map)) {
      if (item.status === 'sending') {
        item.status = 'retrying'
        item.nextAttemptAt = nowIso
        item.updatedAt = nowIso
        recovered = true
      }
    }
    if (recovered) this.writeAll(map)
    void this.drainOnce()
    this.timer = setInterval(() => { void this.drainOnce() }, 5_000)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  async drainOnce(): Promise<number> {
    if (this.draining || !this.deliverFn) return 0
    this.draining = true
    let processed = 0
    try {
      const nowMs = this.now()
      const due = Object.values(this.readAll())
        .filter((item) => (item.status === 'pending' || item.status === 'retrying') && Date.parse(item.nextAttemptAt) <= nowMs)
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))

      for (const candidate of due) {
        if (this.stopped && this.timer !== null) break
        const map = this.readAll()
        const current = map[candidate.id]
        if (!current || (current.status !== 'pending' && current.status !== 'retrying')) continue
        current.status = 'sending'
        current.attempts += 1
        current.updatedAt = new Date(this.now()).toISOString()
        this.writeAll(map)

        let result: NotificationDeliveryResult = 'failed'
        let errorMsg: string | undefined
        try {
          result = await this.deliverFn(current)
        } catch (error) {
          result = 'failed'
          errorMsg = error instanceof Error ? error.message : String(error)
        }

        const afterMap = this.readAll()
        const target = afterMap[candidate.id]
        if (!target) continue
        const finishMs = this.now()
        target.updatedAt = new Date(finishMs).toISOString()
        if (result === 'sent' || result === 'skipped') {
          target.status = 'sent'
          target.lastError = undefined
        } else if (target.attempts >= target.maxAttempts) {
          target.status = 'failed'
          target.lastError = errorMsg || 'IM 发送失败，已达重试上限'
        } else {
          const delay = RETRY_BACKOFF_MS[Math.min(target.attempts - 1, RETRY_BACKOFF_MS.length - 1)]!
          target.status = 'retrying'
          target.nextAttemptAt = new Date(finishMs + delay).toISOString()
          target.lastError = errorMsg || 'IM 发送失败，等待退避重试'
        }
        this.writeAll(afterMap)
        processed += 1
      }
    } finally {
      this.draining = false
    }
    return processed
  }
}
