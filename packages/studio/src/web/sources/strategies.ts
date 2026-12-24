import { SOURCE_BY_ID, type SourceDescriptor } from '@shared/sources'
import type { FeishuChat, FeishuChatsResponse, ProfileDetailResponse, ProfileSourceResponse, ProjectSourceMeta } from '@shared/types'
import { client } from '../api/client'

export type ImSourceId = 'feishu' | 'dingtalk'

export interface ProfileSourceState {
  enabled: boolean
  identityRef: string
  chatId: string
  chatName: string
  listen: string
  directMessages: boolean
  allGroups: boolean
  syncChat: string
  chats: { chatId: string; name: string; listen: string }[]
}

function sourceState(
  id: 'feishu' | 'dingtalk',
  project: ProfileSourceResponse['project'],
  detail: ProfileDetailResponse | null,
  enabledOnProfile: boolean,
): ProfileSourceState {
  const meta = project[id]
  const entry = detail?.settings?.sources?.find((source: { id: string }) => source.id === id)
  const config: ProjectSourceMeta = entry?.value?.config ?? meta ?? {}
  const chats = (config.chats ?? []).map(chat => ({
    chatId: String(chat.chatId ?? '').trim(),
    name: String(chat.name ?? '').trim(),
    listen: chat.listen ?? 'mentions',
  })).filter(chat => chat.chatId)
  const active = chats[0]
  return {
    enabled: Boolean(meta) || enabledOnProfile,
    identityRef: meta?.identityRef || 'default',
    chatId: active?.chatId ?? '',
    chatName: active?.name ?? '',
    listen: active?.listen ?? 'mentions',
    directMessages: config.directMessages ?? id === 'dingtalk',
    allGroups: config.otherChats === 'mentions',
    syncChat: id === 'feishu'
      ? detail?.settings?.blocks?.policy?.value?.sources?.feishu?.syncChat ?? (detail?.settings ? '' : project.feishu?.syncChat ?? '')
      : '',
    chats,
  }
}

function currentChats(state: ProfileSourceState) {
  if (state.chats.length) return state.chats
  return state.chatId.trim()
    ? [{ chatId: state.chatId.trim(), name: state.chatName.trim(), listen: state.listen }]
    : []
}

export interface ProfileSourceStrategy {
  descriptor: SourceDescriptor & { id: ImSourceId }
  chatIdLabel: string
  chatIdPlaceholder: string
  overlayHint: string
  credentialHint?: string
  allGroupsHint: string
  supportsChatPicker: boolean
  fetchChats?: (identityRef?: string) => Promise<FeishuChatsResponse>
  discoverChat?: (
    identityRef?: string,
  ) => Promise<{ ok: boolean; chat?: FeishuChat; user?: { id: string; name: string }; error?: string }>
  supportsAllowedPicker?: boolean
  fetchAllowedUsers?: () => Promise<{ ok: boolean; users: { id: string; name: string }[] }>
  chatEmptyHint?: string
  supportsSyncChat: boolean
  supportsDirectMessages: boolean
  defaultState: (enabledOnProfile: boolean) => ProfileSourceState
  fromSourceData: (
    proj: ProfileSourceResponse['project'],
    detail: ProfileDetailResponse | null,
    enabledOnProfile: boolean,
  ) => ProfileSourceState
  validate: (state: ProfileSourceState) => string | null
  buildSaveArgs: (
    state: ProfileSourceState,
    runtime?: string,
  ) => {
    extraPayload?: Record<string, any>
    config: Record<string, any>
  }
}

const feishuStrategy: ProfileSourceStrategy = {
  descriptor: { ...SOURCE_BY_ID.feishu, id: 'feishu' },
  chatIdLabel: '群（必选）',
  chatIdPlaceholder: 'oc_…',
  overlayHint: '会在 machine 覆盖层加上 dsh-superagent-feishu 行',
  allGroupsHint: '接收所有群的 @（不选群时用这个）——同一条 @ 会同时进入所有开着的项目。',
  supportsChatPicker: true,
  fetchChats: (identityRef) => client.feishuChats(identityRef),
  chatEmptyHint: '读不到群列表，可手动填 oc_…',
  supportsSyncChat: true,
  supportsDirectMessages: true,
  defaultState: (enabledOnProfile) => ({
    enabled: enabledOnProfile,
    identityRef: 'default',
    chatId: '',
    chatName: '',
    listen: 'mentions',
    directMessages: false,
    allGroups: false,
    syncChat: '',
    chats: [],
  }),
  fromSourceData: (project, detail, enabled) => sourceState('feishu', project, detail, enabled),
  validate: (state) => {
    if (state.enabled && !state.directMessages && !currentChats(state).length && !state.allGroups) {
      return '飞书来源至少要开启私聊、选一个群或勾选「接收所有群的 @」'
    }
    if (state.enabled && currentChats(state).some(chat => !/^oc_[A-Za-z0-9]+$/.test(chat.chatId))) {
      return '群 chat id 要以 oc_ 开头'
    }
    if (state.syncChat.trim() && !/^oc_[A-Za-z0-9]+$/.test(state.syncChat.trim())) {
      return '名单同步群要以 oc_ 开头'
    }
    return null
  },
  buildSaveArgs: (state, runtime) => ({
    extraPayload: state.enabled ? { syncChat: state.syncChat.trim() } : undefined,
    config: {
      identityRef: state.identityRef || 'default',
      cli: `${runtime ?? ''}/bin/lark-bot`,
      chats: state.enabled ? currentChats(state) : [],
      directMessages: state.enabled && state.directMessages,
      otherChats: state.enabled && state.allGroups ? 'mentions' : 'none',
    },
  }),
}

const dingtalkStrategy: ProfileSourceStrategy = {
  descriptor: { ...SOURCE_BY_ID.dingtalk, id: 'dingtalk' },
  chatIdLabel: '群 openConversationId（可选）',
  chatIdPlaceholder: 'cidxxxxxxxxxxxxxxxx==',
  overlayHint: '会在 machine 覆盖层加上 dsh-superagent-dingtalk 行（Stream 长连接模式）',
  credentialHint:
    '钉钉应用的 Client ID / Secret 在左侧「机器人身份」页全局配置一次即可。若下拉框暂无目标群，无需开启「所有群的 @」，点击「监听 @」并在群里 @机器人 发一条消息即可自动获取（不会触发工单）。',
  allGroupsHint: '接收所有群的 @（不填群 ID 时用这个）——同一条 @ 会同时进入所有开着的项目。',
  supportsChatPicker: true,
  fetchChats: () => client.dingtalkChats(),
  discoverChat: (identityRef) => client.discoverDingtalkChat(identityRef),
  supportsAllowedPicker: true,
  fetchAllowedUsers: () => client.dingtalkUsers(),
  chatEmptyHint: '暂无已记录的钉钉群，点右侧「监听 @」并在群里 @机器人 获取（也可手填 cid…）',
  supportsSyncChat: false,
  supportsDirectMessages: true,
  defaultState: (enabledOnProfile) => ({
    enabled: enabledOnProfile,
    identityRef: 'default',
    chatId: '',
    chatName: '',
    listen: 'mentions',
    directMessages: true,
    allGroups: false,
    syncChat: '',
    chats: [],
  }),
  fromSourceData: (project, detail, enabled) => sourceState('dingtalk', project, detail, enabled),
  validate: (state) => {
    if (state.enabled && !state.directMessages && !currentChats(state).length && !state.allGroups) {
      return '钉钉来源至少要开启私聊、指定群或所有群的 @ 中的一项'
    }
    return null
  },
  buildSaveArgs: (state) => ({
    config: {
      identityRef: state.identityRef || 'default',
      chats: state.enabled ? currentChats(state) : [],
      directMessages: state.enabled && state.directMessages,
      otherChats: state.enabled && state.allGroups ? 'mentions' : 'none',
    },
  }),
}

export const PROFILE_SOURCE_STRATEGIES: readonly ProfileSourceStrategy[] = [feishuStrategy, dingtalkStrategy]

export const PROFILE_SOURCE_BY_ID: Record<'feishu' | 'dingtalk', ProfileSourceStrategy> = Object.fromEntries(
  PROFILE_SOURCE_STRATEGIES.map((s) => [s.descriptor.id, s]),
) as Record<'feishu' | 'dingtalk', ProfileSourceStrategy>
