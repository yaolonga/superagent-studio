/** Feishu outbound channel: posts threaded bot replies (with automatic local image/file upload) and constructs chat deep links. */
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { key, type ArtifactDelivery, type OutboundArtifact, type OutboundMessage } from '@superagent-studio/core'
import { CliError } from '../../infra/commands.ts'
import { checkedImText } from '../../infra/text.ts'
import type { SourceContext } from '../host.ts'
import type { ChannelLink, ChannelLinks } from '../kind.ts'
import { DEFAULT_MAX_MEDIA_BYTES, IMAGE_MIME_BY_EXT, extractLocalMarkdownMedia } from '../media.ts'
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
  const { cleanedText, images, files } = message.reportVersion && !message.localMarkdown
    ? { cleanedText: rawText, images: [], files: [] } : await extractLocalMarkdownMedia(rawText)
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
/** Sends a single explicit artifact using the Outbox receipt ID as its idempotency key. */
export async function sendFeishuArtifact(host: Pick<SourceContext, 'commands'>, message: OutboundMessage, artifact: OutboundArtifact): Promise<ArtifactDelivery> {
  const target = message.channel.address.messageId
  if (!target) return { state: 'gone' }
  if (artifact.size > DEFAULT_MAX_MEDIA_BYTES) return { state: 'unsupported' }
  const flag = IMAGE_MIME_BY_EXT[extname(artifact.fileName).toLowerCase()] ? '--image' : '--file'
  const directory = await mkdtemp(join(tmpdir(), 'superagent-feishu-'))
  const extension = extname(artifact.fileName)
  const name = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(artifact.fileName) ? artifact.fileName
    : `attachment${/^\.[a-zA-Z0-9]{1,12}$/.test(extension) ? extension : ''}`
  try {
    await copyFile(artifact.path, join(directory, name))
    const result = await host.commands.lark(['im', '+messages-reply', '--message-id', target, flag, name,
      '--reply-in-thread', '--idempotency-key', larkIdempotencyKey(message.id)], directory) as { message_id?: string } | undefined
    return { state: 'sent', ...(typeof result?.message_id === 'string' ? { externalId: result.message_id } : {}) }
  } catch (error) {
    if (gone(error)) return { state: 'gone' }
    throw error
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}
/** Fallback chat link on the bot's brand; the message's own deep link on its Trigger is preferred when available. */
export const feishuLink = (address: Record<string, string>, links: ChannelLinks): ChannelLink => ({
  url: feishuChatLink(links.feishu?.brand ?? 'feishu', address.chatId ?? ''), label: { zh: '飞书消息', en: 'Feishu message' },
  ...address.messageId ? { triggerId: feishuTriggerId(address.messageId) } : {},
})
