/** DingTalk outbound channel: sends replies via OpenAPI / SessionWebhook and constructs channel links. */
import type { OutboundMessage } from '@superagent-studio/core'
import { sendDingTalkMessage } from './client.ts'
import { boundDingTalkState, type DingTalkStateReader } from './read.ts'
import { dingtalkTriggerId, recordDingTalkReplyThread } from './trigger.ts'
import type { ChannelLink } from '../kind.ts'

export function replyThreadRecorder(message: OutboundMessage, state = boundDingTalkState()) {
  const thread = message.channel.thread
  return state && thread ? (sentId: string) => recordDingTalkReplyThread(state, sentId, thread) : undefined
}

export async function sendDingTalk(
  message: OutboundMessage,
  config: { clientId: string; clientSecret: string },
  state: DingTalkStateReader | undefined = boundDingTalkState(),
): Promise<'sent' | 'gone' | 'unknown'> {
  if (message.channel.address.appId && message.channel.address.appId !== config.clientId) return 'gone'
  return sendDingTalkMessage(
    message,
    config,
    fetch,
    replyThreadRecorder(message, state),
  )
}

export const dingtalkLink = (address: Record<string, string>): ChannelLink => ({
  url: '',
  label: { zh: '钉钉消息', en: 'DingTalk message' },
  ...(address.msgId ? { triggerId: dingtalkTriggerId(address.msgId) } : {}),
})
