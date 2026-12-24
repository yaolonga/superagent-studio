/** Shared source strategy descriptors used by both server and web UI. */

export type SourceId = 'feishu' | 'dingtalk' | 'studio'

export interface SourceDescriptor {
  id: SourceId
  label: string
  overlayId: string
  /** Entry exported by the bundled dsh-superagent package, when this source ships with the core bundle. */
  bundleEntry?: string
  healthDescription: string
  chatConflictKind: `${SourceId}-chat`
  chatConflictLabel: string
  broadConflictKind: `${SourceId}-broad`
  broadConflictLabel: string
  directConflictKind: `${SourceId}-direct`
  directConflictLabel: string
}

export const SOURCE_LIST: readonly SourceDescriptor[] = [
  {
    id: 'feishu',
    label: '飞书',
    overlayId: 'dsh-superagent-feishu',
    bundleEntry: 'feishu-watch',
    healthDescription: '飞书长连接事件',
    chatConflictKind: 'feishu-chat',
    chatConflictLabel: '飞书群',
    broadConflictKind: 'feishu-broad',
    broadConflictLabel: '飞书全群 @',
    directConflictKind: 'feishu-direct',
    directConflictLabel: '飞书私聊',
  },
  {
    id: 'dingtalk',
    label: '钉钉',
    overlayId: 'dsh-superagent-dingtalk',
    bundleEntry: 'dingtalk-watch',
    healthDescription: '钉钉 Stream 事件',
    chatConflictKind: 'dingtalk-chat',
    chatConflictLabel: '钉钉群',
    broadConflictKind: 'dingtalk-broad',
    broadConflictLabel: '钉钉全群 @',
    directConflictKind: 'dingtalk-direct',
    directConflictLabel: '钉钉私聊',
  },
  {
    id: 'studio',
    label: 'Studio 助手',
    overlayId: 'dsh-superagent-studio',
    bundleEntry: 'studio-watch',
    healthDescription: 'Studio 全局助手任务交接',
    chatConflictKind: 'studio-chat',
    chatConflictLabel: 'Studio 通道',
    broadConflictKind: 'studio-broad',
    broadConflictLabel: 'Studio 广播',
    directConflictKind: 'studio-direct',
    directConflictLabel: 'Studio 直投',
  },
] as const

export const SOURCE_BY_ID: Record<SourceId, SourceDescriptor> = Object.fromEntries(
  SOURCE_LIST.map((s) => [s.id, s]),
) as Record<SourceId, SourceDescriptor>
