import { createHash } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import type { AssistantImChannelStatus, AssistantImFeishuConfig } from '../../../../shared/assistant.js'
import { run } from '../../../infra/exec.js'
import { rtSpawn } from '../../../infra/runtime.js'
import { identitySummary, resolveFeishuCli } from '../../identity.js'
import type { GlobalImChannel, ImSendTarget, NormalizedImMessage } from './types.js'

const FeishuEventSchema = z.object({
  message_id: z.string(),
  chat_id: z.string(),
  chat_type: z.enum(['p2p', 'group']),
  sender_id: z.string(),
  sender_type: z.enum(['user', 'bot']),
  content: z.string(),
  create_time: z.string(),
  mentions: z.array(z.object({
    id: z.string(),
    key: z.string().optional(),
    name: z.string().optional(),
  })).default([]),
})

function safeIdempotencyKey(raw: string): string {
  if (raw.length <= 48 && /^[A-Za-z0-9._-]+$/.test(raw)) return raw
  return createHash('sha256').update(raw).digest('hex').slice(0, 32)
}

export function parseFeishuInboundEvent(
  rawLine: string,
  botIds: { appId?: string | null; botId?: string | null },
): NormalizedImMessage | null {
  const parsed = FeishuEventSchema.safeParse(JSON.parse(rawLine))
  if (!parsed.success) return null
  const event = parsed.data
  if (event.sender_type !== 'user') return null
  if (botIds.appId && event.sender_id === botIds.appId) return null
  if (botIds.botId && event.sender_id === botIds.botId) return null
  const direct = event.chat_type === 'p2p'
  const mentioned = event.mentions.some(
    (m) => (botIds.appId && m.id === botIds.appId) || (botIds.botId && m.id === botIds.botId),
  ) || (event.mentions.length > 0 && !botIds.botId && !botIds.appId)
  const text = event.mentions.reduce(
    (acc, m) => (m.key && m.name ? acc.replaceAll(m.key, `@${m.name}`) : acc),
    event.content,
  )
  const timeMs = /^\d+$/.test(event.create_time) ? Number(event.create_time) : Date.parse(event.create_time)
  return {
    kind: 'feishu',
    messageId: event.message_id,
    chatId: event.chat_id,
    direct,
    mentioned,
    senderId: event.sender_id,
    text,
    receivedAt: Number.isFinite(timeMs) ? new Date(timeMs).toISOString() : new Date().toISOString(),
  }
}

export class FeishuGlobalImAdapter implements GlobalImChannel {
  readonly kind = 'feishu' as const
  private state: AssistantImChannelStatus['state'] = 'disabled'
  private detail = '未启用'
  private appId: string | null = null
  private botId: string | null = null
  private lastEventAt: string | null = null
  private cliPath: string | null = null
  private child: ChildProcess | null = null
  private stopped = true
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryMs = 1_000
  private generation = 0

  constructor(
    private config: AssistantImFeishuConfig,
    private readonly onMessage: (msg: NormalizedImMessage) => Promise<void>,
    private readonly getBoundCount: () => number,
  ) {}

  updateConfig(next: AssistantImFeishuConfig): void {
    this.config = next
  }

  status(): AssistantImChannelStatus {
    return {
      kind: 'feishu',
      enabled: this.config.enabled,
      state: this.state,
      detail: this.detail,
      identityRef: this.config.identityRef,
      appId: this.appId,
      lastEventAt: this.lastEventAt,
      boundChats: this.getBoundCount(),
    }
  }

  async start(): Promise<void> {
    await this.stop()
    if (!this.config.enabled) {
      this.state = 'disabled'
      this.detail = '未启用'
      return
    }
    this.stopped = false
    const gen = ++this.generation
    this.state = 'starting'
    this.detail = '正在连接飞书长连接…'

    try {
      const cli = resolveFeishuCli(this.config.identityRef)
      this.cliPath = cli
      const summary = identitySummary()
      const matched = summary.feishuList?.find((item) => item.id === this.config.identityRef)
        ?? (this.config.identityRef === 'default' ? summary.feishu : undefined)
      this.appId = matched?.appId ?? null
      const infoRes = await run(cli, ['api', 'GET', '/open-apis/bot/v3/info'], 10_000, {
        LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
        LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
      }).catch(() => null)
      if (infoRes?.ok && infoRes.stdout) {
        try {
          const parsed = JSON.parse(infoRes.stdout) as { bot?: { open_id?: string }; data?: { bot?: { open_id?: string } } }
          this.botId = parsed.bot?.open_id ?? parsed.data?.bot?.open_id ?? null
        } catch {
          this.botId = null
        }
      }
      this.spawnConsumer(cli, gen)
    } catch (error) {
      this.state = 'error'
      this.detail = error instanceof Error ? error.message : String(error)
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.generation++
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    const child = this.child
    this.child = null
    if (child) {
      try {
        child.stdin?.end()
        child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
    }
    if (!this.config.enabled) {
      this.state = 'disabled'
      this.detail = '未启用'
    }
  }

  private spawnConsumer(cli: string, gen: number): void {
    if (this.stopped || gen !== this.generation) return
    const startedAt = Date.now()
    let ready = false
    let diagnostic = ''

    const child = rtSpawn(cli, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot'], {
      env: {
        LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
        LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
      },
    })
    this.child = child

    const stdout = child.stdout ? createInterface({ input: child.stdout }) : null
    const stderr = child.stderr ? createInterface({ input: child.stderr }) : null
    const timeout = setTimeout(() => {
      if (!ready && gen === this.generation && !this.stopped) {
        diagnostic = '飞书长连接 45 秒内未就绪'
        this.state = 'error'
        this.detail = diagnostic
        try { child.kill('SIGTERM') } catch { /* ignore */ }
      }
    }, 45_000)

    stderr?.on('line', (line) => {
      if (/^(?:w\0s\0l\0:|wsl:)/.test(line)) return
      const clean = line.trim().slice(0, 300)
      if (!clean) return
      diagnostic = clean
      if (clean.startsWith('[event] ready')) {
        ready = true
        clearTimeout(timeout)
        this.retryMs = 1_000
        if (gen === this.generation && !this.stopped) {
          this.state = 'ready'
          this.detail = '飞书长连接已就绪，等待消息'
        }
      } else if (/WARN|drop|error/i.test(clean) && gen === this.generation && !this.stopped) {
        this.state = 'error'
        this.detail = clean
      }
    })

    stdout?.on('line', (line) => {
      if (gen !== this.generation || this.stopped || !line.trim() || line.length > 1_048_576) return
      try {
        const msg = parseFeishuInboundEvent(line, { appId: this.appId, botId: this.botId })
        if (!msg) return
        this.lastEventAt = new Date().toISOString()
        void this.onMessage(msg)
      } catch (error) {
        console.error('[assistant-im:feishu] 解析入站消息失败：', error instanceof Error ? error.message : error)
      }
    })

    child.once('error', (error) => {
      clearTimeout(timeout)
      if (gen !== this.generation || this.stopped) return
      this.state = 'error'
      this.detail = `无法启动 lark-cli：${error.message}`
      this.scheduleRetry(cli, gen, Date.now() - startedAt)
    })

    child.once('close', (code) => {
      clearTimeout(timeout)
      stdout?.close()
      stderr?.close()
      if (this.child === child) this.child = null
      if (gen !== this.generation || this.stopped) return
      this.state = 'error'
      this.detail = `飞书长连接已退出（code=${code ?? 'unknown'}）${diagnostic ? `：${diagnostic}` : ''}`
      this.scheduleRetry(cli, gen, Date.now() - startedAt)
    })
  }

  private scheduleRetry(cli: string, gen: number, ranMs: number): void {
    if (this.stopped || gen !== this.generation) return
    this.retryMs = ranMs >= 60_000 ? 1_000 : Math.min(this.retryMs * 2, 60_000)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (this.stopped || gen !== this.generation) return
      this.state = 'starting'
      this.detail = '正在重连飞书长连接…'
      this.spawnConsumer(cli, gen)
    }, this.retryMs)
    this.retryTimer.unref?.()
  }

  async sendText(target: ImSendTarget, text: string, idempotencyKey: string): Promise<'sent' | 'failed'> {
    if (!this.cliPath) {
      try {
        this.cliPath = resolveFeishuCli(this.config.identityRef)
      } catch {
        return 'failed'
      }
    }
    const safeKey = safeIdempotencyKey(idempotencyKey)
    const args = target.replyMessageId
      ? ['im', '+messages-reply', '--message-id', target.replyMessageId, '--markdown', text, '--idempotency-key', safeKey]
      : ['im', '+messages-create', '--chat-id', target.chatId, '--markdown', text, '--idempotency-key', safeKey]
    const res = await run(this.cliPath, args, 20_000, {
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    })
    if (!res.ok) {
      console.error('[assistant-im:feishu] 发送消息失败：', (res.stderr || res.stdout).slice(0, 240))
      return 'failed'
    }
    return 'sent'
  }
}
