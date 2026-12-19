/** DingTalk source kind definition, policy synchronization, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { sendDingTalkArtifact } from './client.ts'
import { dingtalkLink, replyThreadRecorder, sendDingTalk } from './channel.ts'
import { runDingTalk } from './loops.ts'
import { activeCredentials, dingtalkThreadContext } from './read.ts'
import {
  SOURCE,
  dingtalkParent,
  dingtalkRef,
  dingtalkThreadId,
  dingtalkTrigger,
  dingtalkTriggerId,
} from './trigger.ts'
import { sourceContext } from '../host.ts'
import type { SourceKind } from '../kind.ts'
import type { SourceRegistry } from '../registry.ts'

export {
  SOURCE,
  dingtalkParent,
  dingtalkRef,
  dingtalkThreadId,
  dingtalkTrigger,
  dingtalkTriggerId,
} from './trigger.ts'
export { consumerRetry, runDingTalk } from './loops.ts'
export { dingtalkImageKeys, readDingTalkAdmissionImage } from './image.ts'
export { clearDingTalkHistory, dingtalkRead, dingtalkReferences, recordDingTalkTrigger } from './read.ts'

export const DingTalkConfigSchema = z.object({
  clientId: z.string().trim().default(''),
  clientSecret: z.string().trim().default(''),
  // 仅兼容已保存的旧配置；钉钉回复统一使用文本，不再读取或展示此字段。
  cardTemplateId: z.string().trim().max(200).default(''),
  readPageSize: z.number().int().min(1).max(50).default(20),
  chats: z.array(z.object({
    chatId: z.string().trim().min(1),
    name: z.string().trim().max(60).optional(),
    listen: z.enum(['mentions', 'all']),
  }).strict()).refine(chats => new Set(chats.map(c => c.chatId)).size === chats.length, 'Duplicate chat IDs').default([]),
  directMessages: z.boolean().default(true),
  otherChats: z.enum(['none', 'mentions']).default('none'),
}).strict()

export type DingTalkConfig = z.infer<typeof DingTalkConfigSchema>

export const dingtalkKind: SourceKind<DingTalkConfig> = {
  kind: SOURCE,
  title: { zh: '钉钉', en: 'DingTalk' },
  description: {
    zh: '通过钉钉 Stream 长连接接收群聊与私聊消息（含文本、图片与回复上下文），并在原会话回复结果。',
    en: 'Receives group and direct messages (text, images, and reply context) via DingTalk Stream and replies in the originating conversation.',
  },
  schema: DingTalkConfigSchema,
  fields: [
    {
      key: 'clientId',
      type: 'text',
      label: { zh: '应用 Client ID (AppKey)', en: 'App Client ID (AppKey)' },
      hint: { zh: '钉钉企业内部应用机器人的 Client ID。', en: 'Client ID (AppKey) of the DingTalk enterprise bot app.' },
    },
    {
      key: 'clientSecret',
      type: 'secret',
      label: { zh: '应用 Client Secret', en: 'App Client Secret' },
      placeholder: { zh: '输入钉钉企业内部应用机器人的 Client Secret', en: 'Enter Client Secret of the DingTalk enterprise bot app' },
      hint: { zh: '钉钉企业内部应用机器人的 Client Secret。', en: 'Client Secret of the DingTalk enterprise bot app.' },
    },
    {
      key: 'chats',
      type: 'rows',
      label: { zh: '接收的群', en: 'Chats' },
      hint: { zh: '“仅 @”只接收 @ 机器人的消息；“全部消息”还会接收其他消息供策略评估与上下文保留。', en: '"@ only" receives mentions; "All" also receives unaddressed messages for evaluation and context.' },
      columns: [
        {
          key: 'chatId',
          type: 'text',
          label: { zh: '群', en: 'Chat' },
          choose: { zh: '选择已记录的群', en: 'Choose a known chat' },
        },
        {
          key: 'listen',
          type: 'select',
          label: { zh: '接收', en: 'Receive' },
          options: [
            { value: 'mentions', label: { zh: '仅 @', en: '@ only' } },
            { value: 'all', label: { zh: '全部消息', en: 'All' } },
          ],
        },
      ],
    },
    {
      key: 'otherChats',
      type: 'select',
      label: { zh: '其他群', en: 'Other chats' },
      options: [{ value: 'none', label: { zh: '不接收', en: 'Not received' } }, { value: 'mentions', label: { zh: '仅 @', en: '@ only' } }],
    },
    { key: 'directMessages', type: 'switch', label: { zh: '接收私聊', en: 'Direct messages' } },
    {
      key: 'readPageSize',
      type: 'number',
      advanced: true,
      min: 1,
      max: 50,
      label: { zh: '每页消息数', en: 'Messages per page' },
      hint: { zh: '智能体读取钉钉话题和会话历史时，每页的消息数。', en: 'Messages per page when agents read DingTalk Threads and chat history.' },
    },
  ],
  health: ['dingtalk'],
  scope({ meta }, config) {
    if (meta.direct === true) {
      return config.directMessages
        ? { listened: true, observed: false, row: 'direct' }
        : { listened: false, reason: 'direct_messages_not_allowed' }
    }
    const chat = config.chats.find(item => item.chatId === meta.chatId)
    if (chat) return { listened: true, observed: chat.listen === 'all', row: chat.chatId }
    return config.otherChats === 'mentions'
      ? { listened: true, observed: false, row: 'other' }
      : { listened: false, reason: 'chat_not_allowed' }
  },
  channel: {
    allowed: (address, config) =>
      (!address.appId || address.appId === config.clientId)
      && dingtalkKind.scope!({ meta: { chatId: address.conversationId ?? '', direct: address.conversationType === '1' } }, config).listened,
    send: (_host, message) => sendDingTalk(message, activeCredentials()),
    sendArtifact: (_host, message, artifact) => sendDingTalkArtifact(message, artifact, activeCredentials(), fetch, replyThreadRecorder(message)),
    link: address => dingtalkLink(address),
  },
  threadContext: dingtalkThreadContext,
  find: query => ({ threads: [], terms: [...new Set(query.match(/msg[A-Za-z0-9_+/=-]{6,}/g) ?? [])] }),
  repliesTo: trigger => dingtalkParent(trigger),
  policy: {
    unnamed: { person: { zh: '钉钉用户', en: 'DingTalk user' }, bot: { zh: '钉钉机器人', en: 'DingTalk bot' } },
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().trim().min(1), name: z.string().trim().max(100).optional() }).strict())
        .refine(users => new Set(users.map(user => user.id)).size === users.length, 'Duplicate user ids').default([]),
    }).strict(),
    fields: [
      {
        key: 'allowed',
        type: 'rows',
        label: { zh: '能发起工作的钉钉用户', en: 'DingTalk users who may originate work' },
        columns: [
          { key: 'id', type: 'text', label: { zh: 'staffId / senderId', en: 'staffId / senderId' } },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
        ],
      },
    ],
    explicit: {
      zh: '名单内的人 @ 机器人或私聊机器人，总是明确的请求，不需要配置。',
      en: 'Someone on the list who mentions the bot or messages it directly always makes an explicit request.',
    },
    rows(stored) {
      const config = DingTalkConfigSchema.parse(stored)
      const mentions = { zh: '仅 @', en: '@ only' }
      return [
        ...config.chats.map(chat => ({
          id: chat.chatId,
          label: chat.name || chat.chatId,
          note: chat.listen === 'all' ? { zh: '全部消息', en: 'All' } : mentions,
          cells: { listedUnaddressed: chat.listen === 'all', unlistedAddressed: true, unlistedUnaddressed: chat.listen === 'all' },
        })),
        {
          id: 'other',
          label: { zh: '其他群', en: 'Other chats' },
          note: config.otherChats === 'mentions' ? mentions : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: config.otherChats === 'mentions', unlistedUnaddressed: false },
        },
        {
          id: 'direct',
          label: { zh: '私聊', en: 'Direct messages' },
          note: config.directMessages ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: config.directMessages, unlistedUnaddressed: false },
        },
      ]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_DINGTALK_BOT', description: { zh: '钉钉机器人 Client ID', en: 'DingTalk bot Client ID' } },
      { key: 'DSH_SUPERAGENT_DINGTALK_CHAT', description: { zh: '接下工单的钉钉会话 ID；不是从钉钉来时为空', en: 'DingTalk conversationId that started the ticket' } },
    ],
    values: ({ trigger }) => ({
      DSH_SUPERAGENT_DINGTALK_BOT: activeCredentials().clientId,
      DSH_SUPERAGENT_DINGTALK_CHAT: trigger?.source === SOURCE ? String(trigger.meta.chatId ?? '') : '',
    }),
  },
}

export const dingtalkSettings = (sources: SourceRegistry): DingTalkConfig =>
  sources.instance<DingTalkConfig>(SOURCE)?.config ?? DingTalkConfigSchema.parse({})

export const name = 'dsh-superagent-dingtalk'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(dingtalkKind), 'dingtalk: source kind')
  ctx.effect(() => {
    const controller = new AbortController()
    const running = runDingTalk(sourceContext(ctx.orchestrator, dingtalkKind), controller.signal)
    return async () => {
      controller.abort()
      await running
    }
  }, 'dingtalk: stream')
}
