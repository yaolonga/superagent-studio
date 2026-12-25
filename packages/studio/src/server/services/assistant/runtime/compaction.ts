import { Agent } from '@earendil-works/pi-agent-core'
import type { AssistantConversation } from '../../../../shared/assistant.js'
import { RUNTIME } from '../../../infra/exec.js'
import { readProviderKey } from '../../catalog.js'
import { type AssistantStore, redactSecrets, truncateText } from '../store.js'
import { formatTextWithAttachments } from './messages.js'
import {
  buildPiModel,
  createPiStreamFn,
  estimateTokens,
  normalizeContextWindow,
  resolveSelectedModel,
} from './models.js'

export interface CompactConversationOptions {
  store: AssistantStore
  conversationId: string
  requestedModelKey?: string
  systemPrompt: string
  allowDuringRun?: boolean
  isRunActive?: (conversationId: string) => boolean
}

export async function compactAssistantConversationWithPrompt(
  options: CompactConversationOptions,
): Promise<AssistantConversation> {
  const { store, conversationId, requestedModelKey, systemPrompt, allowDuringRun = false, isRunActive } = options
  if (!allowDuringRun && isRunActive?.(conversationId)) {
    throw new Error('会话正在生成回复，请结束后再压缩上下文')
  }
  const conv = store.getConversation(conversationId)
  if (!conv) throw new Error('会话不存在')
  const keepRecent = 4
  const startIdx = Math.min(conv.compactedCount ?? 0, conv.messages.length)
  if (conv.messages.length - startIdx <= keepRecent) {
    throw new Error('当前未压缩的消息不超过 4 条，无需压缩')
  }

  const targetEnd = conv.messages.length - keepRecent
  const slice = conv.messages.slice(startIdx, targetEnd)
  const sliceIds = slice.map((m) => m.id)
  const prevCompactedCount = conv.compactedCount ?? 0
  const transcript = slice
    .map((m) => `[${m.role === 'user' ? '用户' : '助手'}] ${truncateText(m.text, 800)}`)
    .join('\n')

  let summary = ''
  try {
    const selected = resolveSelectedModel(requestedModelKey || conv.modelKey)
    const contextWindow = normalizeContextWindow(conv.contextWindow)
    const piModel = buildPiModel(selected.provider, selected.modelId, {
      reasoning: false,
      contextWindow,
      hasImages: false,
    })
    const summarizer = new Agent({
      initialState: {
        systemPrompt:
          '请把以下对话压缩成一段高密度的中文结构化摘要（不超过 600 字），保留：1) 用户核心目标；2) 已核实的项目/诊断事实与证据；3) 已提议或已执行的操作；4) 未决问题与下一步。只输出摘要正文，不要寒暄。',
        model: piModel,
        thinkingLevel: 'off',
        tools: [],
        messages: [],
      },
      streamFn: createPiStreamFn(),
      getApiKey: () => {
        const envName = selected.provider.apiKeyEnv
        if (!envName) return undefined
        return readProviderKey(RUNTIME, envName) || undefined
      },
    })
    let buf = ''
    const unsub = summarizer.subscribe((event) => {
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        buf += event.assistantMessageEvent.delta
      }
    })
    await summarizer.prompt(
      `${conv.contextSummary ? `【已有摘要】\n${conv.contextSummary}\n\n` : ''}【待压缩对话】\n${transcript}`,
    )
    await summarizer.waitForIdle()
    unsub()
    summary = redactSecrets(buf.trim())
  } catch {
    summary = ''
  }

  if (!summary) {
    const fallbackLines = slice
      .filter((m) => m.text.trim())
      .slice(-8)
      .map((m) => `- ${m.role === 'user' ? '用户' : '助手'}：${m.text.replace(/\s+/g, ' ').slice(0, 120)}`)
    summary = truncateText(
      [conv.contextSummary, ...fallbackLines].filter(Boolean).join('\n'),
      1600,
    )
  }

  // 压缩完成后重新读取最新会话并校验范围未被并发修改，仅局部更新摘要字段，绝不覆盖并发消息或审批状态。
  const latest = store.getConversation(conversationId)
  if (!latest) throw new Error('会话在压缩期间已被删除')
  const latestCompacted = latest.compactedCount ?? 0
  const rangeStillValid =
    latestCompacted === prevCompactedCount
    && latest.messages.length >= targetEnd
    && sliceIds.every((id, offset) => latest.messages[startIdx + offset]?.id === id)
  if (!rangeStillValid) {
    return latest
  }

  latest.contextSummary = summary
  latest.compactedCount = targetEnd
  const contextWindow = normalizeContextWindow(latest.contextWindow)
  const keptText = latest.messages
    .slice(targetEnd)
    .map((m) => formatTextWithAttachments(m.text, m.attachments))
    .join('\n')
  const totalTokens = estimateTokens(`${systemPrompt}\n${summary}\n${keptText}`)
  latest.lastUsage = {
    input: totalTokens,
    output: 0,
    totalTokens,
    contextWindow,
  }
  const saved = store.saveConversation(latest)
  store.appendAudit({
    conversationId: latest.id,
    kind: 'context_compacted',
    name: 'compact_context',
    summary: `压缩 ${slice.length} 条历史消息，保留最近 ${keepRecent} 条（估算 ${totalTokens} tokens）`,
  })
  return saved
}
