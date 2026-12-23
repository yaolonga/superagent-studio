import { useState } from 'react'
import type { WorkspaceItem, WorkspaceSessionItem } from '../api.ts'
import { Icon, Tag } from '../controls.tsx'
import { usePanel } from '../provider.tsx'
import { ticketMark } from '../marks.ts'
import { Hint, SessionButton, StageMark, When } from '../widgets.tsx'
import { CliIcon } from '../settings/cli-workers.tsx'
import { directoryHint } from './session.tsx'
import { executorLabel, sessionDisplayName, sessionStateLabel } from './labels.ts'

export function WorkspaceTree({
  items, masterSessionId, activeWorkspace, activeSession, onSelect,
}: {
  items: WorkspaceItem[]
  masterSessionId?: string
  activeWorkspace?: WorkspaceItem
  activeSession?: WorkspaceSessionItem
  onSelect(workspace: WorkspaceItem, sessionId?: string): void
}) {
  const { t } = usePanel()
  const [expandedSessions, setExpandedSessions] = useState<Record<string, boolean>>({})

  return <div className="dt-ws-tree" role="group" aria-label={t('workspaceMainSessionTitle')}>
    <section className="dt-ws-master">
      <div className="dt-ws-master-icon"><Icon name="session" size={18} /></div>
      <div className="dt-ws-master-copy">
        <strong>{t('workspaceMainSessionTitle')}</strong>
        <span>{t('workspaceMainSessionHint')}</span>
      </div>
      {masterSessionId ? <SessionButton sessionId={masterSessionId} label={t('openMaster')} variant="outline" />
        : <span className="dt-hint">{t('workspaceSessionNotReady')}</span>}
    </section>
    <div className="dt-ws-tree-children">
      <div className="dt-ws-tree-label"><span>{t('workspaceAgentWorkspaces')}</span><span>{items.length}</span></div>
      {items.map(workspace => {
        const isSelectedWorkspace = activeWorkspace?.ticketId === workspace.ticketId
        const summarySession = isSelectedWorkspace ? activeSession : workspace.sessions[0]
        const { executor, directory } = summarySession?.location ?? workspace
        const status = ticketMark(t, { ...workspace, ended: workspace.ended })
        return <div key={workspace.ticketId} className={`dt-ws-card${isSelectedWorkspace ? ' dt-ws-card-active' : ''}`}>
          <button type="button" className="dt-ws-card-btn" onClick={() => onSelect(workspace)}>
            <div className="dt-ws-card-title">
              <span className="dt-ws-agent-icon"><CliIcon id={executor.kind === 'embedded-dsh' ? 'dsh' : executor.providerId} size={18} /></span>
              <span className="dt-row-title">{workspace.ticketTitle}</span>
            </div>
            <div className="dt-row-meta">
              <StageMark state={status.dot} icon={status.icon} label={status.label} />
              <Tag tone="neutral">{executorLabel(t, executor)}</Tag>
              <When at={workspace.updatedAt} />
            </div>
            {workspace.worktreeName && <div className="dt-ws-worktree"><Icon name="pull" size={12} />{workspace.worktreeName}</div>}
            <div className="dt-hint dt-mono dt-ellipsis" title={directory}>{directory || directoryHint(t, summarySession)}</div>
          </button>
          <div className="dt-ws-sessions">
            {!summarySession ? <span className="dt-hint">{t('workspaceSessionEmpty')}</span> : (() => {
              const sessionsOpen = Boolean(expandedSessions[workspace.ticketId])
              const summaryLabel = workspace.sessions.length === 1
                ? sessionDisplayName(t, summarySession)
                : t('workspaceSessionsToggle', { count: workspace.sessions.length })
              const summaryState = workspace.sessions.length === 1
                ? sessionStateLabel(t, summarySession.state)
                : `${sessionDisplayName(t, summarySession)} · ${sessionStateLabel(t, summarySession.state)}`
              return <>
                <button type="button" className="dt-ws-sessions-toggle" aria-expanded={sessionsOpen}
                  onClick={() => setExpandedSessions(previous => ({ ...previous, [workspace.ticketId]: !previous[workspace.ticketId] }))}>
                  <span className="dt-ws-sessions-lead">
                    <Icon name={sessionsOpen ? 'chevron-down' : 'chevron-right'} size={12} />
                    <span>{summaryLabel}</span>
                  </span>
                  <span className="dt-hint">{summaryState}</span>
                </button>
                {sessionsOpen && workspace.sessions.map(session => {
                  const selected = isSelectedWorkspace && activeSession?.id === session.id
                  return <button key={session.id} type="button"
                    className={`dt-ws-session${selected ? ' dt-ws-session-active' : ''}`}
                    onClick={() => onSelect(workspace, session.id)}>
                    <span>{sessionDisplayName(t, session)}</span>
                    <span className="dt-hint">{sessionStateLabel(t, session.state)}</span>
                  </button>
                })}
              </>
            })()}
          </div>
        </div>
      })}
      {items.length === 0 && <Hint>{t('workspacesEmpty')}</Hint>}
    </div>
  </div>
}
