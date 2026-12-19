/** DingTalk background Stream loop: maintains WebSocket connection, caches chat labels and history, and dispatches triggers. */
import { setTimeout as delay } from 'node:timers/promises'
import { threadKey } from '@superagent-studio/core'
import { KV } from '../../kv.ts'
import {
  openDingTalkStream,
  streamAck,
  type DingTalkBotMessage,
  type StreamFrame,
} from './client.ts'
import { bindDingTalkCredentials, bindDingTalkState, recordDingTalkTrigger, resolveDingTalkReplyThread } from './read.ts'
import { dingtalkTrigger, SOURCE } from './trigger.ts'
import { dingtalkKind, type DingTalkConfig } from './index.ts'
import { health, type SourceContext } from '../host.ts'

const MAX_CACHED_LABELS = 200

export const consumerRetry = (previous: number | undefined, ranMs: number): number =>
  previous === undefined || ranMs >= 60_000 ? 1000 : Math.min(previous * 2, 60_000)

function cacheChatLabel(ctx: SourceContext, msg: DingTalkBotMessage): void {
  if (!msg.conversationId || !msg.conversationTitle) return
  const current = ctx.state.get(KV.sources.labels(SOURCE)) ?? {}
  if (current[msg.conversationId] === msg.conversationTitle) return
  const entries = Object.entries({ ...current, [msg.conversationId]: msg.conversationTitle })
  const bounded = entries.length > MAX_CACHED_LABELS ? entries.slice(entries.length - MAX_CACHED_LABELS) : entries
  ctx.state.set(KV.sources.labels(SOURCE), Object.fromEntries(bounded))
}

export async function processDingTalkMessage(
  ctx: SourceContext,
  config: DingTalkConfig,
  msg: DingTalkBotMessage,
): Promise<void> {
  const trigger = dingtalkTrigger({ ...msg, robotCode: config.clientId }, id => resolveDingTalkReplyThread(ctx.state, msg.conversationId, id))
  if (!trigger) return
  const scope = dingtalkKind.scope!(trigger, config)
  // Cache group display title when the chat is listened or explicitly @mentioned so newly discovered chats show names instead of raw IDs.
  if (scope.listened || msg.isInAtList) {
    cacheChatLabel(ctx, msg)
  }
  const result = await ctx.receive(trigger)
  if (!scope.listened) return
  // A duplicate may have been filtered before this chat was enabled. Only recover originally listened messages.
  const retained = result === 'stored' ? trigger : result === 'duplicate' ? ctx.triggers.received?.(trigger.id) : undefined
  if (!retained || retained.source !== SOURCE || retained.meta.chatId !== msg.conversationId) return
  recordDingTalkTrigger(retained, ctx.state)
  if (result !== 'stored') return
  const chatId = String(trigger.meta.chatId ?? '')
  if (!chatId) return
  const name = ctx.state.get(KV.sources.labels(SOURCE))?.[chatId] ?? msg.conversationTitle ?? chatId
  const chat = trigger.meta.direct === true ? { value: { zh: '私聊', en: 'Direct message' } } : { value: name }
  for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { facts: { chat } })
}

async function connectStream(ctx: SourceContext, config: DingTalkConfig, signal: AbortSignal): Promise<void> {
  const { endpoint, ticket } = await openDingTalkStream(config.clientId, config.clientSecret, fetch, signal)
  signal.throwIfAborted()
  const wsUrl = `${endpoint}?ticket=${encodeURIComponent(ticket)}`
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      signal.removeEventListener('abort', onAbort)
      try { ws.close() } catch {}
      if (err) reject(err)
      else resolve()
    }
    const onAbort = () => finish()
    const deadline = setTimeout(() => finish(new Error('DingTalk Stream WebSocket connection timed out')), 30_000)
    signal.addEventListener('abort', onAbort, { once: true })

    ws.addEventListener('open', () => {
      if (settled) return
      clearTimeout(deadline)
      ctx.report(SOURCE, { state: 'ready', detail: 'DingTalk Stream connected' })
    })

    let chain = Promise.resolve()
    ws.addEventListener('message', event => {
      chain = chain.then(async () => {
        if (settled) return
        try {
          const frame = JSON.parse(String(event.data)) as StreamFrame
          if (frame.type === 'SYSTEM' && frame.headers.topic === 'ping') {
            ws.send(streamAck(frame.headers.messageId, frame.data))
            return
          }
          if (frame.type === 'SYSTEM' && frame.headers.topic === 'disconnect') {
            finish()
            return
          }
          if (frame.type === 'CALLBACK' && frame.headers.topic === '/v1.0/im/bot/messages/get') {
            const currentConfig = ctx.config<DingTalkConfig>(SOURCE)
            if (!currentConfig || currentConfig.clientId !== config.clientId || currentConfig.clientSecret !== config.clientSecret) return
            const payload = JSON.parse(frame.data) as DingTalkBotMessage
            await processDingTalkMessage(ctx, currentConfig, payload)
            // Ack only after parsing, scope-checked caching, and durable ctx.receive() succeed.
            if (!settled) ws.send(streamAck(frame.headers.messageId, { status: 'SUCCESS' }))
          }
        } catch (error) {
          ctx.report(SOURCE, {
            state: 'error',
            detail: `DingTalk message handling failed: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
      })
    })

    ws.addEventListener('close', () => finish())
    ws.addEventListener('error', () => finish(new Error('DingTalk Stream WebSocket error')))
  })
}

export async function runDingTalk(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  bindDingTalkState(ctx.state)
  const unbindCredentials = bindDingTalkCredentials(() => ctx.config<DingTalkConfig>(SOURCE))
  let retry: number | undefined

  try {
    while (!signal.aborted) {
      const config = ctx.config<DingTalkConfig>(SOURCE)
      if (!config) {
        ctx.report(SOURCE, health('paused', 'sourceOff'))
        await delay(5000, undefined, { signal }).catch(() => {})
        continue
      }
      if (!config.clientId || !config.clientSecret) {
        ctx.report(SOURCE, health('paused', 'setupPending'))
        await delay(5000, undefined, { signal }).catch(() => {})
        continue
      }

      const running = new AbortController()
      const check = setInterval(() => {
        const latest = ctx.config<DingTalkConfig>(SOURCE)
        if (!latest || latest.clientId !== config.clientId || latest.clientSecret !== config.clientSecret) {
          running.abort()
        }
      }, 5000)
      const onAbort = () => running.abort()
      signal.addEventListener('abort', onAbort, { once: true })

      const began = Date.now()
      try {
        await connectStream(ctx, config, running.signal)
      } catch (error) {
        if (!running.signal.aborted) ctx.report(SOURCE, { state: 'error', detail: String(error) })
      } finally {
        clearInterval(check)
        signal.removeEventListener('abort', onAbort)
      }

      if (running.signal.aborted) continue
      retry = consumerRetry(retry, Date.now() - began)
      await delay(retry, undefined, { signal }).catch(() => {})
    }
  } finally {
    unbindCredentials()
  }
}
