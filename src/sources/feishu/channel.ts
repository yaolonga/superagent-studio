/** Feishu outbound channel: posts threaded bot replies (with automatic local image/file upload) and constructs chat deep links. */
import { basename, dirname } from 'node:path'
import { key, type OutboundMessage } from '../../core/index.ts'
import { CliError } from '../../infra/commands.ts'
import { checkedImText } from '../../infra/text.ts'
import type { SourceContext } from '../host.ts'
import type { ChannelLink, ChannelLinks } from '../kind.ts'
import { extractLocalMarkdownMedia } from '../media.ts'
import { feishuTriggerId } from './trigger.ts'

/** Feishu or Lark AppLink that opens a chat; used when the message's own link was not delivered with the event. */
export const feishuChatLink = (brand: 'feishu' | 'lark', chatId: string): string =>
  `https://applink.${brand === 'lark' ? 'larksuite.com' : 'feishu.cn'}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
/**
 * True when Feishu permanently rejects a reply because the target message was recalled, withdrawn, or not found.
 * Only a Feishu response carrying one of these error codes means the target message is gone; timeouts or crashes do not.
 */
const gone = (error: unknown): boolean => error instanceof CliError && error.code !== undefined && (error.code === 230011
  || /withdrawn/i.test(error.message) || (Math.floor(error.code / 100) === 2300 && /not found/i.test(error.message)))
const larkIdempotencyKey = (value: string): string => value.length <= 50 ? value : key(value)

/** Replies in the topic of the target message and uploads existing local images/files; Feishu keeps at most one reply per idempotency key. */
export async function sendFeishu(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const messageId = message.channel.address.messageId
  if (!messageId) throw new Error('Missing Feishu reply target')
  const rawText = checkedImText(message.text)
  const { cleanedText, images, files } = await extractLocalMarkdownMedia(rawText)
  const text = cleanedText || rawText
  const reply = ['im', '+messages-reply', '--message-id', messageId, '--markdown', text, '--reply-in-thread', '--idempotency-key', larkIdempotencyKey(message.id)]
  try { await host.commands.lark(reply) }
  catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }

  const sendMedia = async (items: readonly { path: string }[], flag: '--image' | '--file') => {
    for (let i = 0; i < items.length; i++) {
      const filePath = items[i]!.path
      const mediaKey = key(message.id, flag, String(i))
      try {
        // `lark-cli +messages-reply` rejects absolute paths and `..`, so pass cwd=dirname and relative basename.
        await host.commands.lark(
          ['im', '+messages-reply', '--message-id', messageId, flag, basename(filePath), '--reply-in-thread', '--idempotency-key', mediaKey],
          dirname(filePath),
        )
      } catch {
        // Best-effort attachment upload; never fail the already-delivered markdown reply.
      }
    }
  }
  await sendMedia(images, '--image')
  await sendMedia(files, '--file')
  return 'sent'
}
/** Fallback chat link on the bot's brand; the message's own deep link on its Trigger is preferred when available. */
export const feishuLink = (address: Record<string, string>, links: ChannelLinks): ChannelLink => ({
  url: feishuChatLink(links.feishu?.brand ?? 'feishu', address.chatId ?? ''), label: { zh: '飞书消息', en: 'Feishu message' },
  ...address.messageId ? { triggerId: feishuTriggerId(address.messageId) } : {},
})
