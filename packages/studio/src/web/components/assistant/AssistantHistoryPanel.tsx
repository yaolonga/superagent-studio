import type { AssistantConversationSummary } from '@shared/assistant'
import { Icon } from '../Icons'
import { SourceIcon } from '../SourceIcon'
import {
  HISTORY_CHANNEL_META,
  type HistoryChannel,
  conversationChannel,
  conversationWho,
  formatHistoryTime,
} from './assistantHelpers'

export interface AssistantHistoryPanelProps {
  conversations: AssistantConversationSummary[]
  activeId?: string
  historyFilter: 'all' | HistoryChannel
  historyFilterTabs: Array<'all' | HistoryChannel>
  historyCounts: Record<HistoryChannel, number>
  historyGroups: Array<{ kind: HistoryChannel; items: AssistantConversationSummary[] }>
  onFilterChange(filter: 'all' | HistoryChannel): void
  onOpen(id: string): void
  onRemove(id: string): void
  onClose(): void
}

export function AssistantHistoryPanel({
  conversations,
  activeId,
  historyFilter,
  historyFilterTabs,
  historyCounts,
  historyGroups,
  onFilterChange,
  onOpen,
  onRemove,
  onClose,
}: AssistantHistoryPanelProps) {
  return (
    <div className="studio-assistant-history" role="dialog" aria-label="历史会话">
      <div className="studio-assistant-history-head">
        <span className="studio-hist-head-label">
          <Icon name="history" size={15} />
          历史会话
          <span className="studio-hist-count">{conversations.length}</span>
        </span>
        <button
          type="button"
          className="studio-hist-close"
          title="关闭历史会话（返回对话）"
          aria-label="关闭历史会话"
          onClick={onClose}
        >
          <Icon name="close" size={15} />
        </button>
      </div>
      {conversations.length ? (
        <>
          <div className="studio-hist-filters" role="tablist" aria-label="按来源筛选会话">
            {historyFilterTabs.map((tabKey) => {
              const count = tabKey === 'all' ? conversations.length : historyCounts[tabKey]
              const selected = historyFilter === tabKey
              return (
                <button
                  key={tabKey}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`studio-hist-filter${selected ? ' is-active' : ''}`}
                  onClick={() => onFilterChange(tabKey)}
                >
                  {tabKey !== 'all' ? <SourceIcon id={tabKey} size={14} /> : null}
                  <span>{tabKey === 'all' ? '全部' : HISTORY_CHANNEL_META[tabKey].short}</span>
                  <span className="studio-hist-filter-count">{count}</span>
                </button>
              )
            })}
          </div>
          <div className="studio-hist-scroll">
            {historyGroups.length ? (
              <div className="studio-hist-groups">
                {historyGroups.map((group) => (
                  <section key={group.kind} className="studio-hist-group">
                    {historyFilter === 'all' ? (
                      <div className="studio-hist-group-head">
                        <SourceIcon id={group.kind} size={14} />
                        <span>{HISTORY_CHANNEL_META[group.kind].label}</span>
                        <span className="studio-hist-filter-count">{group.items.length}</span>
                      </div>
                    ) : null}
                    <ul>
                      {group.items.map((item) => {
                        const kind = conversationChannel(item)
                        const who = conversationWho(item)
                        const displayTitle = item.title?.trim() || '未命名会话'
                        const relTime = formatHistoryTime(item.updatedAt)
                        return (
                          <li
                            key={item.id}
                            className={`studio-hist-row${activeId === item.id ? ' is-active' : ''}`}
                          >
                            <button
                              type="button"
                              className="studio-assistant-history-item"
                              onClick={() => onOpen(item.id)}
                            >
                              <span className={`studio-hist-icon-box is-${kind}`} aria-hidden="true">
                                <SourceIcon id={kind} size={16} />
                              </span>
                              <span className="studio-hist-body">
                                <span className="studio-hist-title-row">
                                  <strong title={displayTitle}>{displayTitle}</strong>
                                  {relTime ? (
                                    <time dateTime={item.updatedAt}>{relTime}</time>
                                  ) : null}
                                </span>
                                <span className="studio-hist-who" title={who.title}>
                                  {who.text}
                                </span>
                                <span className="studio-hist-meta">
                                  <span>{item.messageCount} 条消息</span>
                                  {item.activeRun ? (
                                    <span className="studio-hist-badge is-live">
                                      <span className="studio-codex-live-dot" />
                                      生成中
                                    </span>
                                  ) : null}
                                  {item.pendingApprovals > 0 ? (
                                    <span className="studio-hist-badge is-warn">
                                      {item.pendingApprovals} 待确认
                                    </span>
                                  ) : null}
                                </span>
                              </span>
                            </button>
                            <button
                              type="button"
                              className="studio-hist-delete"
                              title="删除会话"
                              aria-label={`删除会话 ${displayTitle}`}
                              onClick={() => onRemove(item.id)}
                            >
                              <Icon name="trash" size={15} />
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  </section>
                ))}
              </div>
            ) : (
              <p className="studio-hist-empty">当前来源暂无历史会话</p>
            )}
          </div>
        </>
      ) : (
        <div className="studio-hist-scroll">
          <p className="studio-hist-empty">暂无历史会话</p>
        </div>
      )}
    </div>
  )
}
