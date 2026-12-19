/** Trigger-scoped DingTalk context reader backed by local retained conversation history and reply summaries. */
import type { Trigger } from '@superagent-studio/core'
import { family } from '../../kv.ts'
import { dingtalkImageKeys, readDingTalkAdmissionImage } from './image.ts'
import { DINGTALK_REPLY_THREAD_TTL_MS, dingtalkRef, lookupDingTalkReplyThread, SOURCE, type DingTalkRef } from './trigger.ts'
import type { ContextMessage, ThreadContext } from '../kind.ts'

export interface DingTalkStoredMessage {
  id: string
  chatId: string
  from: string
  at: string
  receivedAt?: number
  text: string
  rootId?: string
  parentId?: string
  replySummary?: string
}

export interface DingTalkStateReader {
  get<V>(key: string & { readonly __value?: V }): V | undefined
  set<V>(key: string & { readonly __value?: V }, value: V): void
}

const MAX_CHAT_HISTORY = 500
const dingtalkChatKey = family<DingTalkStoredMessage[], [chatId: string]>('dingtalk-chat:')
const memoryChats = new Map<string, DingTalkStoredMessage[]>()
let boundState: DingTalkStateReader | undefined

export function bindDingTalkState(state: DingTalkStateReader | undefined): void {
  if (boundState !== state) clearDingTalkHistory()
  boundState = state
}

export const boundDingTalkState = (): DingTalkStateReader | undefined => boundState

export function clearDingTalkHistory(): void {
  memoryChats.clear()
}

function readChat(chatId: string, state = boundState): DingTalkStoredMessage[] {
  if (state && state !== boundState) return state.get(dingtalkChatKey(chatId)) ?? []
  const fromMemory = memoryChats.get(chatId)
  if (fromMemory?.length) return fromMemory
  const fromState = state?.get(dingtalkChatKey(chatId))
  if (Array.isArray(fromState) && fromState.length) {
    memoryChats.set(chatId, fromState)
    return fromState
  }
  return []
}

/** Resolve only new replies. A late parent can extend a known chain without moving earlier deliveries. */
export function resolveDingTalkReplyThread(state: DingTalkStateReader, chatId: string, parentId: string, now = Date.now()): string | undefined {
  const prefix = `${SOURCE}:${chatId}:`
  const sent = lookupDingTalkReplyThread(state, parentId, now)
  if (sent?.startsWith(prefix)) return sent

  const cutoff = now - DINGTALK_REPLY_THREAD_TTL_MS
  const roots = new Map<string, string>()
  for (const item of readChat(chatId, state)) {
    if (item.chatId === chatId && item.rootId && (item.receivedAt ?? Date.parse(item.at)) >= cutoff) roots.set(item.id, item.rootId)
  }
  const seen = new Set<string>()
  let id = parentId
  while (roots.has(id)) {
    if (seen.has(id)) return undefined
    seen.add(id)
    id = roots.get(id)!
  }
  return id === parentId ? undefined : prefix + id
}

/** Persists a normalized DingTalk message into the per-chat local history index for later context reads. */
export function recordDingTalkTrigger(trigger: Trigger, state = boundState): void {
  if (trigger.source !== SOURCE) return
  const chatId = typeof trigger.meta.chatId === 'string' ? trigger.meta.chatId : ''
  const messageId = typeof trigger.meta.messageId === 'string' ? trigger.meta.messageId : ''
  if (!chatId || !messageId) return
  const current = readChat(chatId, state)
  if (current.some(item => item.id === messageId)) return

  const from = typeof trigger.meta.senderNick === 'string' && trigger.meta.senderNick
    ? trigger.meta.senderNick
    : trigger.actor.id
  const entry: DingTalkStoredMessage = {
    id: messageId,
    chatId,
    from,
    at: trigger.at,
    receivedAt: Date.now(),
    text: trigger.text,
    ...(typeof trigger.meta.rootId === 'string' ? { rootId: trigger.meta.rootId } : {}),
    ...(typeof trigger.meta.parentId === 'string' ? { parentId: trigger.meta.parentId } : {}),
    ...(typeof trigger.meta.replySummary === 'string' ? { replySummary: trigger.meta.replySummary } : {}),
  }

  const updated = [...current, entry].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
  const trimmed = updated.length > MAX_CHAT_HISTORY ? updated.slice(updated.length - MAX_CHAT_HISTORY) : updated
  state?.set(dingtalkChatKey(chatId), trimmed)
  if (state === boundState) memoryChats.set(chatId, trimmed)
}

export function dingtalkReferences(ref: DingTalkRef) {
  const read = (section: string) => `dingtalk/${ref.triggerId}/${section}`
  return {
    skill: 'dsh-superagent-dingtalk',
    message: read('message'),
    root: read('root'),
    parent: read('parent'),
    thread: read('thread'),
    around: read('around'),
  }
}

export function dingtalkResource(resource: string) {
  const match = /^dingtalk\/([^/]+)\/(message|root|parent|thread|around)(?:\/([^/]+))?$/.exec(resource)
  if (!match || (match[3] && match[2] !== 'thread' && match[2] !== 'around')) {
    throw new Error('Use dingtalk/<trigger-id>/message, /root, /parent, /thread or /around; follow returned next_resource for another page')
  }
  return {
    triggerId: match[1]!,
    section: match[2]!,
    cursor: match[3] ? decodeURIComponent(match[3]) : undefined,
  }
}

function toContextMessage(item: DingTalkStoredMessage): ContextMessage {
  return {
    id: item.id,
    from: item.from,
    at: item.at,
    text: item.text,
    ...(item.parentId ? { reply_to: item.parentId } : {}),
  }
}

export interface DingTalkPage<M> {
  status: string
  messages: M[]
  next_resource: string | null
}

export interface DingTalkOne<M> {
  status: string
  message: M | null
}

function paginateMessages(
  items: DingTalkStoredMessage[],
  triggerId: string,
  section: 'thread' | 'around',
  pageSize: number,
  cursor: string | undefined,
): DingTalkPage<ContextMessage> {
  const offset = cursor ? Math.max(0, Number.parseInt(cursor, 10) || 0) : 0
  const slice = items.slice(offset, offset + pageSize)
  const nextOffset = offset + slice.length
  const next = nextOffset < items.length ? `dingtalk/${triggerId}/${section}/${nextOffset}` : null
  return {
    status: 'available',
    messages: slice.map(toContextMessage),
    next_resource: next,
  }
}

/** Reads retained local DingTalk messages for a trigger (`message`, `parent`, `root`, `thread`, or `around`). */
export function dingtalkRead(
  ref: DingTalkRef,
  resource: string,
  pageSize = 20,
  fallbackTrigger?: Trigger,
): DingTalkPage<ContextMessage> | DingTalkOne<ContextMessage> {
  const request = dingtalkResource(resource)
  if (request.triggerId !== ref.triggerId) throw new Error('A DingTalk source trigger is required')

  const chat = readChat(ref.chatId)
  const source = chat.find(item => item.id === ref.messageId)
    ?? (fallbackTrigger && {
      id: ref.messageId,
      chatId: ref.chatId,
      from: typeof fallbackTrigger.meta.senderNick === 'string' && fallbackTrigger.meta.senderNick
        ? fallbackTrigger.meta.senderNick
        : fallbackTrigger.actor.id,
      at: fallbackTrigger.at,
      text: fallbackTrigger.text,
      ...(typeof fallbackTrigger.meta.rootId === 'string' ? { rootId: fallbackTrigger.meta.rootId } : {}),
      ...(typeof fallbackTrigger.meta.parentId === 'string' ? { parentId: fallbackTrigger.meta.parentId } : {}),
      ...(typeof fallbackTrigger.meta.replySummary === 'string' ? { replySummary: fallbackTrigger.meta.replySummary } : {}),
    })

  if (request.section === 'message') {
    return { status: source ? 'available' : 'unavailable', message: source ? toContextMessage(source) : null }
  }

  if (request.section === 'parent') {
    const parentId = source?.parentId
    if (!parentId) return { status: 'no_parent', message: null }
    const parent = chat.find(item => item.id === parentId)
    if (parent) return { status: 'available', message: toContextMessage(parent) }
    if (source?.replySummary) {
      return {
        status: 'available',
        message: { id: parentId, from: 'replied', at: source.at, text: source.replySummary },
      }
    }
    return { status: 'unavailable', message: null }
  }

  if (request.section === 'root') {
    const rootId = source?.rootId ?? source?.parentId
    if (!rootId || rootId === ref.messageId) return { status: 'no_root', message: null }
    const root = chat.find(item => item.id === rootId)
    if (root) return { status: 'available', message: toContextMessage(root) }
    if (source?.replySummary && rootId === source.parentId) {
      return {
        status: 'available',
        message: { id: rootId, from: 'replied', at: source.at, text: source.replySummary },
      }
    }
    return { status: 'unavailable', message: null }
  }

  if (request.section === 'thread') {
    const rootId = source?.rootId ?? ref.messageId
    const threadItems = chat.filter(item => item.id === rootId || item.rootId === rootId || item.parentId === rootId)
    if (threadItems.length <= 1) return { status: 'no_thread', messages: [], next_resource: null }
    return paginateMessages(threadItems, ref.triggerId, 'thread', pageSize, request.cursor)
  }

  // `around`: return messages around the source message (or up to `pageSize` when paging).
  if (!chat.length) {
    return {
      status: 'available',
      messages: source ? [toContextMessage(source)] : [],
      next_resource: null,
    }
  }
  if (request.cursor) {
    return paginateMessages(chat, ref.triggerId, 'around', pageSize, request.cursor)
  }
  const index = chat.findIndex(item => item.id === ref.messageId)
  if (index < 0) return paginateMessages(chat.slice(-pageSize), ref.triggerId, 'around', pageSize, undefined)
  const start = Math.max(0, index - 5)
  const end = Math.min(chat.length, index + 6)
  const messages = chat.slice(start, end).map(toContextMessage)
  return {
    status: 'available',
    messages,
    next_resource: start > 0 ? `dingtalk/${ref.triggerId}/around/0` : null,
  }
}

function sourceRef(trigger: Trigger): DingTalkRef {
  const ref = dingtalkRef(trigger)
  if (!ref) throw new Error('A DingTalk source trigger is required')
  return ref
}

export const dingtalkThreadContext: ThreadContext<{ clientId: string; clientSecret: string; readPageSize?: number }> = {
  messageId: trigger => String(trigger.meta.messageId ?? ''),
  read: async (_commands, trigger, part, cursor, config) => {
    const ref = sourceRef(trigger)
    const resource = `dingtalk/${trigger.id}/${part}${cursor ? '/' + encodeURIComponent(cursor) : ''}`
    const pageSize = config.readPageSize ?? 20
    const body = dingtalkRead(ref, resource, pageSize, trigger)
    if (part === 'thread' && body.status === 'no_thread') {
      const around = dingtalkRead(ref, `dingtalk/${trigger.id}/around`, 5, trigger)
      const aroundMessages = 'messages' in around ? around.messages : []
      return {
        messages: aroundMessages,
        body: { status: 'chat_neighbours', messages: aroundMessages },
        status: 'chat_neighbours',
      }
    }
    const messages = 'messages' in body ? body.messages : body.message ? [body.message] : []
    const next = 'next_resource' in body && body.next_resource
      ? decodeURIComponent(body.next_resource.split('/').at(-1)!)
      : undefined
    return { messages, next, body: { ...body }, status: body.status }
  },
  images: dingtalkImageKeys,
  image: (agent, _commands, trigger, message, downloadCode, _stateDir, signal) => {
    // Config credentials are attached by the host runtime when `dingtalk` source is active; fallback uses active stream config.
    const active = activeCredentials()
    return readDingTalkAdmissionImage(
      agent,
      active,
      message.id || String(trigger.meta.messageId ?? ''),
      message.text,
      downloadCode,
      signal,
    )
  },
}

type DingTalkCredentials = { clientId: string; clientSecret: string }
const noCredentials: DingTalkCredentials = { clientId: '', clientSecret: '' }
let credentials = (): DingTalkCredentials => noCredentials

/** 使用实时来源配置读取凭据，避免配置切换后仍向旧机器人发送。 */
export function bindDingTalkCredentials(value: DingTalkCredentials | (() => DingTalkCredentials | undefined)): () => void {
  const read = typeof value === 'function' ? () => value() ?? noCredentials : () => value
  credentials = read
  return () => { if (credentials === read) credentials = () => noCredentials }
}

export function activeCredentials(): DingTalkCredentials {
  return credentials()
}
