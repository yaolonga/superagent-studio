import { createHash } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { basename, dirname, posix } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import type { AssistantImChannelStatus, AssistantImFeishuConfig } from '../../../../shared/assistant.js'
import { run } from '../../../infra/exec.js'
import { rtSpawn } from '../../../infra/runtime.js'
import { identitySummary, resolveFeishuCli } from '../../identity.js'
import type {
  ApprovalCardPayload,
  GlobalImChannel,
  ImSendTarget,
  NormalizedImCardAction,
  NormalizedImMessage,
} from './types.js'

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
  const botMentions = event.mentions.filter(
    (m) => (botIds.appId && m.id === botIds.appId) || (botIds.botId && m.id === botIds.botId)
      || (!botIds.botId && !botIds.appId),
  )
  const mentioned = botMentions.length > 0
  const botMentionTexts = botMentions.flatMap((m) => [
    ...(m.name ? [`@${m.name}`] : []),
    ...(m.key ? [m.key] : []),
  ])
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
    ...(botMentionTexts.length ? { botMentionTexts } : {}),
    receivedAt: Number.isFinite(timeMs) ? new Date(timeMs).toISOString() : new Date().toISOString(),
  }
}

const FeishuCardEventSchema = z.object({
  type: z.literal('card.action.trigger').optional(),
  event_id: z.string(),
  message_id: z.string(),
  chat_id: z.string(),
  operator_id: z.string(),
  action_tag: z.string().optional(),
  action_value: z.string().optional(),
  token: z.string().optional(),
  timestamp: z.string().optional(),
})

const CARD_HEADER_TEMPLATE: Record<ApprovalCardPayload['tone'], string> = {
  pending: 'blue',
  high_risk: 'orange',
  disabled: 'grey',
  approved: 'green',
  rejected: 'grey',
  failed: 'red',
  expired: 'grey',
}

export function buildFeishuApprovalCardJson(card: ApprovalCardPayload): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = []
  if (card.fields.length) {
    elements.push({
      tag: 'markdown',
      content: card.fields.map((f) => `**${f.key}**：${f.value}`).join('\n'),
    })
  }
  if (card.note) {
    elements.push({
      tag: 'markdown',
      content: card.note,
    })
  }
  if (card.buttons?.length) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'small',
      columns: card.buttons.map((btn) => ({
        tag: 'column',
        width: 'auto',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: btn.label },
            type: btn.type,
            behaviors: [{ type: 'callback', value: btn.value }],
          },
        ],
      })),
    })
  }
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      template: CARD_HEADER_TEMPLATE[card.tone] ?? 'blue',
      title: { tag: 'plain_text', content: card.title },
      ...(card.subtitle ? { subtitle: { tag: 'plain_text', content: card.subtitle } } : {}),
    },
    body: { elements },
  }
}

export function parseFeishuCardActionEvent(rawLine: string): NormalizedImCardAction | null {
  const parsed = FeishuCardEventSchema.safeParse(JSON.parse(rawLine))
  if (!parsed.success) return null
  const event = parsed.data
  if (event.action_tag && event.action_tag !== 'button') return null
  let value: Record<string, unknown> = {}
  if (event.action_value) {
    try {
      const decoded = JSON.parse(event.action_value) as unknown
      if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
        value = decoded as Record<string, unknown>
      }
    } catch {
      return null
    }
  }
  const timeMs = event.timestamp && /^\d+$/.test(event.timestamp)
    ? Number(event.timestamp)
    : Date.now()
  return {
    kind: 'feishu',
    eventId: event.event_id,
    messageId: event.message_id,
    chatId: event.chat_id,
    operatorId: event.operator_id,
    ...(event.token ? { token: event.token } : {}),
    value,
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
  private cardChild: ChildProcess | null = null
  private stopped = true
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private cardRetryTimer: ReturnType<typeof setTimeout> | null = null
  private retryMs = 1_000
  private cardRetryMs = 2_000
  private generation = 0
  private readonly chatNameCache = new Map<string, string>()
  private readonly memberNameCache = new Map<string, Map<string, string>>()
  private readonly userNameCache = new Map<string, string>()
  private readonly metaFailedAt = new Map<string, number>()

  constructor(
    private config: AssistantImFeishuConfig,
    private readonly onMessage: (msg: NormalizedImMessage) => Promise<void>,
    private readonly getBoundCount: () => number,
    private readonly onCardAction?: (action: NormalizedImCardAction) => Promise<void>,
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
      if (this.onCardAction) {
        this.spawnCardConsumer(cli, gen)
      }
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
    if (this.cardRetryTimer) {
      clearTimeout(this.cardRetryTimer)
      this.cardRetryTimer = null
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
    const cardChild = this.cardChild
    this.cardChild = null
    if (cardChild) {
      try {
        cardChild.stdin?.end()
        cardChild.kill('SIGTERM')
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
        void this.resolveMessageNames(cli, msg)
          .catch(() => {})
          .finally(() => {
            void this.onMessage(msg)
          })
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

  private spawnCardConsumer(cli: string, gen: number): void {
    if (this.stopped || gen !== this.generation || !this.onCardAction) return
    const startedAt = Date.now()
    const child = rtSpawn(cli, ['event', 'consume', 'card.action.trigger', '--as', 'bot'], {
      env: {
        LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
        LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
      },
    })
    this.cardChild = child
    const stdout = child.stdout ? createInterface({ input: child.stdout }) : null
    const stderr = child.stderr ? createInterface({ input: child.stderr }) : null

    stderr?.on('line', (line) => {
      if (/^(?:w\0s\0l\0:|wsl:)/.test(line)) return
      const clean = line.trim().slice(0, 240)
      if (clean.startsWith('[event] ready')) {
        this.cardRetryMs = 2_000
      }
    })
    stdout?.on('line', (line) => {
      if (gen !== this.generation || this.stopped || !line.trim() || line.length > 1_048_576) return
      try {
        const action = parseFeishuCardActionEvent(line)
        if (!action) return
        this.lastEventAt = new Date().toISOString()
        void this.onCardAction?.(action)
      } catch (error) {
        console.error('[assistant-im:feishu] 解析卡片回调失败：', error instanceof Error ? error.message : error)
      }
    })
    child.once('error', () => {
      this.scheduleCardRetry(cli, gen, Date.now() - startedAt)
    })
    child.once('close', () => {
      stdout?.close()
      stderr?.close()
      if (this.cardChild === child) this.cardChild = null
      this.scheduleCardRetry(cli, gen, Date.now() - startedAt)
    })
  }

  private scheduleCardRetry(cli: string, gen: number, ranMs: number): void {
    if (this.stopped || gen !== this.generation || !this.onCardAction) return
    this.cardRetryMs = ranMs >= 60_000 ? 2_000 : Math.min(this.cardRetryMs * 2, 120_000)
    this.cardRetryTimer = setTimeout(() => {
      this.cardRetryTimer = null
      if (this.stopped || gen !== this.generation) return
      this.spawnCardConsumer(cli, gen)
    }, this.cardRetryMs)
    this.cardRetryTimer.unref?.()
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

  async sendImage(target: ImSendTarget, filePath: string, idempotencyKey: string): Promise<'sent' | 'failed'> {
    if (!this.cliPath) {
      try {
        this.cliPath = resolveFeishuCli(this.config.identityRef)
      } catch {
        return 'failed'
      }
    }
    const isPosixPath = filePath.startsWith('/')
    const dir = isPosixPath ? posix.dirname(filePath) : dirname(filePath)
    const name = isPosixPath ? posix.basename(filePath) : basename(filePath)
    const safeKey = safeIdempotencyKey(idempotencyKey)
    const args = target.replyMessageId
      ? ['im', '+messages-reply', '--message-id', target.replyMessageId, '--image', name, '--idempotency-key', safeKey]
      : ['im', '+messages-create', '--chat-id', target.chatId, '--image', name, '--idempotency-key', safeKey]
    const res = await run(this.cliPath, args, 30_000, {
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    }, dir)
    if (!res.ok) {
      console.error('[assistant-im:feishu] 发送图片失败：', (res.stderr || res.stdout).slice(0, 240))
      return 'failed'
    }
    return 'sent'
  }

  async sendApprovalCard(
    target: ImSendTarget,
    card: ApprovalCardPayload,
    idempotencyKey: string,
  ): Promise<'sent' | 'failed'> {
    if (!this.cliPath) {
      try {
        this.cliPath = resolveFeishuCli(this.config.identityRef)
      } catch {
        return 'failed'
      }
    }
    const content = JSON.stringify(buildFeishuApprovalCardJson(card))
    const safeKey = safeIdempotencyKey(idempotencyKey)
    const args = target.replyMessageId
      ? ['im', '+messages-reply', '--message-id', target.replyMessageId, '--msg-type', 'interactive', '--content', content, '--idempotency-key', safeKey]
      : ['im', '+messages-create', '--chat-id', target.chatId, '--msg-type', 'interactive', '--content', content, '--idempotency-key', safeKey]
    const res = await run(this.cliPath, args, 20_000, {
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    })
    if (!res.ok) {
      console.error('[assistant-im:feishu] 发送审批卡片失败：', (res.stderr || res.stdout).slice(0, 240))
      return 'failed'
    }
    return 'sent'
  }

  async updateCard(token: string, card: ApprovalCardPayload): Promise<'updated' | 'failed'> {
    if (!this.cliPath) {
      try {
        this.cliPath = resolveFeishuCli(this.config.identityRef)
      } catch {
        return 'failed'
      }
    }
    const data = JSON.stringify({
      token,
      card: buildFeishuApprovalCardJson(card),
    })
    const res = await run(
      this.cliPath,
      ['api', 'POST', '/open-apis/interactive/v1/card/update', '--as', 'bot', '--data', data],
      15_000,
      {
        LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
        LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
      },
    )
    if (!res.ok) {
      console.error('[assistant-im:feishu] 更新审批卡片失败：', (res.stderr || res.stdout).slice(0, 240))
      return 'failed'
    }
    return 'updated'
  }

  private isMetaCoolingDown(key: string): boolean {
    const failedAt = this.metaFailedAt.get(key)
    return typeof failedAt === 'number' && Date.now() - failedAt < 5 * 60_000
  }

  private async resolveMessageNames(cli: string, msg: NormalizedImMessage): Promise<void> {
    if (!/^oc_[A-Za-z0-9]+$/.test(msg.chatId)) return
    const env = {
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    }
    if (!msg.direct && !msg.chatName) {
      const cached = this.chatNameCache.get(msg.chatId)
      if (cached) {
        msg.chatName = cached
      } else if (!this.isMetaCoolingDown(`chat:${msg.chatId}`)) {
        const res = await run(cli, ['api', 'GET', `/open-apis/im/v1/chats/${msg.chatId}`], 5_000, env).catch(() => null)
        const text = res?.stdout || ''
        const brace = text.indexOf('{')
        let resolved = ''
        if (brace >= 0) {
          try {
            const payload = JSON.parse(text.slice(brace)) as { code?: number; data?: { name?: string } }
            if (!payload.code && payload.data?.name) resolved = String(payload.data.name).trim()
          } catch {
            /* ignore */
          }
        }
        if (resolved) {
          this.chatNameCache.set(msg.chatId, resolved)
          msg.chatName = resolved
        } else {
          this.metaFailedAt.set(`chat:${msg.chatId}`, Date.now())
        }
      }
    }
    if (!msg.senderName) {
      const cachedUser = this.userNameCache.get(msg.senderId)
      if (cachedUser) {
        msg.senderName = cachedUser
      } else {
        // 1) 优先查通讯录用户详情（需 contact:user.base:readonly；即使无共同群也可拿到昵称）
        if (/^ou_[A-Za-z0-9]+$/.test(msg.senderId) && !this.isMetaCoolingDown('contact:user')) {
          const params = JSON.stringify({ user_id_type: 'open_id' })
          const res = await run(
            cli,
            ['api', 'GET', `/open-apis/contact/v3/users/${msg.senderId}`, '--params', params],
            5_000,
            env,
          ).catch(() => null)
          const text = res?.stdout || ''
          const brace = text.indexOf('{')
          let userName = ''
          if (brace >= 0) {
            try {
              const payload = JSON.parse(text.slice(brace)) as {
                code?: number
                data?: { user?: { name?: string; en_name?: string; nickname?: string } }
              }
              if (!payload.code && payload.data?.user) {
                userName = String(
                  payload.data.user.name ?? payload.data.user.nickname ?? payload.data.user.en_name ?? '',
                ).trim()
              }
            } catch {
              /* ignore */
            }
          }
          if (userName) {
            this.userNameCache.set(msg.senderId, userName)
            msg.senderName = userName
          } else {
            this.metaFailedAt.set('contact:user', Date.now())
          }
        }
        // 2) 群聊查本群成员（复用 im:chat:readonly / im:chat.members:read）
        if (!msg.senderName && !msg.direct) {
          const senderName = await this.loadChatMembers(cli, msg.chatId, env).then((m) => m?.get(msg.senderId))
          if (senderName) msg.senderName = senderName
        }
        // 3) 私聊（p2p）不支持 /members；兜底扫描机器人已加入的群成员缓存（免申请通讯录权限）
        if (!msg.senderName && msg.direct && !this.isMetaCoolingDown('p2p-group-scan')) {
          const listed = await run(cli, ['im', '+chat-list', '--json'], 8_000, env).catch(() => null)
          const text = listed?.stdout || ''
          const brace = text.indexOf('{')
          let chatIds: string[] = []
          if (brace >= 0) {
            try {
              const payload = JSON.parse(text.slice(brace)) as {
                data?: { chats?: Array<{ chat_id?: string; chatId?: string }>; items?: Array<{ chat_id?: string; chatId?: string }> }
                items?: Array<{ chat_id?: string; chatId?: string }>
              }
              const list = payload.data?.chats ?? payload.data?.items ?? payload.items ?? []
              chatIds = list
                .map((c) => String(c.chat_id ?? c.chatId ?? '').trim())
                .filter((id) => /^oc_[A-Za-z0-9]+$/.test(id))
                .slice(0, 10)
            } catch {
              /* ignore */
            }
          }
          if (!chatIds.length) {
            this.metaFailedAt.set('p2p-group-scan', Date.now())
          } else {
            for (const gid of chatIds) {
              const members = await this.loadChatMembers(cli, gid, env)
              const found = members?.get(msg.senderId)
              if (found) {
                msg.senderName = found
                break
              }
            }
            if (!msg.senderName) this.metaFailedAt.set('p2p-group-scan', Date.now())
          }
        }
      }
    }
  }

  private async loadChatMembers(
    cli: string,
    chatId: string,
    env: Record<string, string>,
  ): Promise<Map<string, string> | null> {
    const existing = this.memberNameCache.get(chatId)
    if (existing) return existing
    if (this.isMetaCoolingDown(`members:${chatId}`)) return null
    const params = JSON.stringify({ member_id_type: 'open_id', page_size: 100 })
    const res = await run(
      cli,
      ['api', 'GET', `/open-apis/im/v1/chats/${chatId}/members`, '--params', params],
      5_000,
      env,
    ).catch(() => null)
    const text = res?.stdout || ''
    const brace = text.indexOf('{')
    if (brace >= 0) {
      try {
        const payload = JSON.parse(text.slice(brace)) as {
          code?: number
          data?: { items?: Array<{ member_id?: string; open_id?: string; id?: string; name?: string; member_name?: string }> }
        }
        if (!payload.code && Array.isArray(payload.data?.items)) {
          const members = new Map<string, string>()
          for (const item of payload.data.items) {
            const id = String(item.member_id ?? item.open_id ?? item.id ?? '').trim()
            const name = String(item.name ?? item.member_name ?? '').trim()
            if (id && name) {
              members.set(id, name)
              this.userNameCache.set(id, name)
            }
          }
          this.memberNameCache.set(chatId, members)
          return members
        }
      } catch {
        /* ignore */
      }
    }
    this.metaFailedAt.set(`members:${chatId}`, Date.now())
    return null
  }
}
