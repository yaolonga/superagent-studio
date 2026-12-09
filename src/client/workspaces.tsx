/** Workspaces tab: browse execution workspaces categorized by driver, inspect worker sessions, and page through transcripts. */
import { useEffect, useState } from 'react'
import { usePoll, type WorkspaceItem, type WorkspaceSessionItem } from './api.ts'
import { Button, Icon, Pill, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { ticketMark } from './marks.ts'
import { errorText, valueLabel } from './text.ts'
import { ClampText, Hint, LabelValue, LoadMore, LoadState, MarkdownLite, Section, SessionButton, StageMark, StatusHead, When } from './widgets.tsx'

function executorLabel(t: ReturnType<typeof usePanel>['t'], executor: { kind: string; providerId: string; placement: string }): string {
  if (executor.kind === 'embedded-dsh') return t('driverDsh')
  if (executor.providerId === 'codex' && executor.placement === 'local') return t('driverCodex')
  return t('workspaceExecutorOther', {
    provider: executor.providerId,
    placement: valueLabel(t, 'placement', executor.placement),
  })
}

function sessionDisplayName(t: ReturnType<typeof usePanel>['t'], session: WorkspaceSessionItem): string {
  if (session.kind === 'dsh-session') return t('workspaceDshSession')
  return t('workspaceAttemptSession', { number: session.attemptNumber })
}

function sessionTone(state: string): 'info' | 'neutral' | 'danger' | 'success' {
  if (state === 'running' || state === 'starting') return 'info'
  if (state === 'terminal') return 'neutral'
  return 'neutral'
}

function TranscriptViewer({
  workspace,
  session,
}: {
  workspace: WorkspaceItem
  session: WorkspaceSessionItem | undefined
}) {
  const { t, call, navigate } = usePanel()
  const [extraEntries, setExtraEntries] = useState<Array<{ id: string; at: string; role: string; text: string; turnId?: string }>>([])
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string>()

  const attemptId = session?.kind === 'hosted-attempt' ? session.id : undefined
  const { data, error } = usePoll(
    () => call('GET tickets/:id/transcript', {
      id: workspace.ticketId,
      query: attemptId ? { attemptId } : undefined,
    }),
    [workspace.ticketId, attemptId ?? 'latest'],
  )

  useEffect(() => {
    setExtraEntries([])
    setNextCursor(undefined)
    setMoreError(undefined)
  }, [workspace.ticketId, attemptId])

  useEffect(() => {
    if (extraEntries.length === 0) setNextCursor(data?.nextCursor)
  }, [data?.nextCursor, extraEntries.length])

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return
    setLoadingMore(true)
    setMoreError(undefined)
    try {
      const page = await call('GET tickets/:id/transcript', {
        id: workspace.ticketId,
        query: { ...(attemptId ? { attemptId } : {}), cursor: nextCursor },
      })
      setExtraEntries(prev => {
        const seen = new Set(prev.map(e => e.id))
        return [...prev, ...page.entries.filter(e => !seen.has(e.id))]
      })
      setNextCursor(page.nextCursor)
    } catch (failure) {
      setMoreError(errorText(failure))
    } finally {
      setLoadingMore(false)
    }
  }

  const baseEntries = data?.entries ?? []
  const seenBase = new Set(baseEntries.map(e => e.id))
  const entries = [...baseEntries, ...extraEntries.filter(e => !seenBase.has(e.id))]
  const status = ticketMark(t, { ...workspace, ended: workspace.ended })

  return <div className="dt-ws-detail">
    <div className="dt-ws-detail-head">
      <div className="dt-row-title">
        <button type="button" className="dt-textlink" onClick={() => navigate({ page: 'execution', id: workspace.ticketId })}>
          {workspace.ticketTitle}
        </button>
      </div>
      <div className="dt-row-meta">
        <StageMark state={status.dot} icon={status.icon} label={status.label} />
        <Tag tone="neutral">{executorLabel(t, workspace.executor)}</Tag>
        {session && <Tag tone={sessionTone(session.state)}>{sessionDisplayName(t, session)} · {session.state}</Tag>}
        {workspace.executor.kind === 'embedded-dsh' && session?.nativeThreadId && (
          <SessionButton variant="outline" sessionId={session.nativeThreadId} label={t('openBuiltinSession')} />
        )}
        <Button variant="ghost" size="sm" icon={<Icon name="external" size={13} />}
          onClick={() => navigate({ page: 'execution', id: workspace.ticketId })}>
          {t('workspaceOpenTicket')}
        </Button>
      </div>
      <div className="dt-kv-stack">
        <LabelValue label={t('workspaceDirectory')} value={<span className="dt-mono">{workspace.directory}</span>} />
        {session?.nativeThreadId && (
          <LabelValue label={t('workspaceNativeThread')} value={<span className="dt-mono">{session.nativeThreadId}</span>} />
        )}
        {session?.exitReason && <Hint>{session.exitReason}</Hint>}
      </div>
    </div>

    <Section title={t('executionTranscript')} count={entries.length}>
      <LoadState error={error} loading={!data} />
      {moreError && <p className="dt-error">{moreError}</p>}
      {data && (entries.length === 0
        ? <Hint>{t('executionTranscriptEmpty')}</Hint>
        : <ul className="dt-list">
            {entries.map(entry => <li key={entry.id} className="dt-row">
              <div className="dt-row-main">
                <div className="dt-row-meta">
                  <Tag tone={entry.role === 'assistant' ? 'info' : entry.role === 'tool' ? 'neutral' : 'outline'}>{entry.role}</Tag>
                  {entry.at && <When at={entry.at} />}
                </div>
                <div className="dt-row-quote">
                  {entry.role === 'assistant' ? <MarkdownLite text={entry.text} /> : <ClampText text={entry.text} />}
                </div>
              </div>
            </li>)}
          </ul>)}
      {nextCursor && <div style={{ marginTop: 8 }}>
        <LoadMore onMore={() => { void loadMore() }} />
      </div>}
    </Section>
  </div>
}

export function WorkspacesPage({
  ticketId,
  driverFilter,
  attemptId,
}: {
  ticketId?: string
  driverFilter?: string
  attemptId?: string
}) {
  const { t, call, navigate } = usePanel()
  const { data, error } = usePoll(() => call('GET workspaces'), [])
  const [selectedTicket, setSelectedTicket] = useState<string | undefined>(ticketId)
  const [selectedSession, setSelectedSession] = useState<string | undefined>(attemptId)
  const category = driverFilter || 'all'

  useEffect(() => {
    setSelectedTicket(ticketId)
    setSelectedSession(attemptId)
  }, [ticketId, attemptId])

  const allItems = data?.items ?? []
  const filtered = category === 'all'
    ? allItems
    : allItems.filter(item => `${item.executor.kind}:${item.executor.placement}:${item.executor.providerId}` === category)

  const activeWorkspace = (selectedTicket ? filtered.find(item => item.ticketId === selectedTicket) : undefined)
    ?? filtered[0]

  const activeSession = activeWorkspace
    ? (selectedSession ? activeWorkspace.sessions.find(s => s.id === selectedSession) : undefined) ?? activeWorkspace.sessions[0]
    : undefined

  return <>
    <StatusHead hint={t('workspacesIntro')} settings="execution" />
    <LoadState error={error} loading={!data} />
    {data && <>
      <div className="dt-filters">
        <Pill active={category === 'all'} onClick={() => {
          setSelectedTicket(undefined)
          setSelectedSession(undefined)
          navigate({ page: 'workspaces' }, true)
        }}>
          {t('workspaceAll')} ({allItems.length})
        </Pill>
        {data.categories.map(cat => <Pill key={cat.key} active={category === cat.key}
          onClick={() => {
            setSelectedTicket(undefined)
            setSelectedSession(undefined)
            navigate({ page: 'workspaces', query: { driver: cat.key } }, true)
          }}>
          {executorLabel(t, cat)} ({cat.count})
        </Pill>)}
      </div>

      {filtered.length === 0 ? <Hint>{t('workspacesEmpty')}</Hint> : (
        <div className="dt-ws-layout">
          <div className="dt-ws-list">
            {filtered.map(ws => {
              const isSelectedWs = activeWorkspace?.ticketId === ws.ticketId
              const status = ticketMark(t, { ...ws, ended: ws.ended })
              return <div key={ws.ticketId} className={`dt-ws-card${isSelectedWs ? ' dt-ws-card-active' : ''}`}>
                <button type="button" className="dt-ws-card-btn" onClick={() => {
                  setSelectedTicket(ws.ticketId)
                  setSelectedSession(ws.sessions[0]?.id)
                }}>
                  <div className="dt-row-title">{ws.ticketTitle}</div>
                  <div className="dt-row-meta">
                    <StageMark state={status.dot} icon={status.icon} label={status.label} />
                    <Tag tone="neutral">{executorLabel(t, ws.executor)}</Tag>
                    <When at={ws.updatedAt} />
                  </div>
                  <div className="dt-hint dt-mono dt-ellipsis" title={ws.directory}>{ws.directory}</div>
                </button>
                <div className="dt-ws-sessions">
                  {ws.sessions.length === 0 ? <span className="dt-hint">{t('workspaceSessionEmpty')}</span> : ws.sessions.map(sess => {
                    const isSelectedSess = isSelectedWs && activeSession?.id === sess.id
                    return <button key={sess.id} type="button"
                      className={`dt-ws-session${isSelectedSess ? ' dt-ws-session-active' : ''}`}
                      onClick={() => {
                        setSelectedTicket(ws.ticketId)
                        setSelectedSession(sess.id)
                      }}>
                      <span>{sessionDisplayName(t, sess)}</span>
                      <span className="dt-hint">{sess.state}</span>
                    </button>
                  })}
                </div>
              </div>
            })}
          </div>
          {activeWorkspace ? <TranscriptViewer workspace={activeWorkspace} session={activeSession} /> : <Hint>{t('workspaceSelectHint')}</Hint>}
        </div>
      )}
    </>}
  </>
}
