/** Workspaces tab: browse execution workspaces categorized by driver, inspect worker sessions, and view conversational transcripts. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { usePoll, type TranscriptEntry, type WorkspaceItem, type WorkspaceSessionItem } from './api.ts'
import { Button, Icon, Pill, StateDot, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { ticketMark } from './marks.ts'
import { errorText, valueLabel } from './text.ts'
import { ClampText, Hint, KeyValues, LoadState, MarkdownLite, Section, SessionButton, StageMark, StatusHead, When } from './widgets.tsx'

type T = ReturnType<typeof usePanel>['t']

function executorLabel(t: T, executor: { kind: string; providerId: string; placement: string }): string {
  if (executor.kind === 'embedded-dsh') return t('driverDsh')
  if (executor.providerId === 'codex' && executor.placement === 'local') return t('driverCodex')
  if (executor.providerId === 'claude-code' && executor.placement === 'local') return t('driverClaude')
  return t('workspaceExecutorOther', {
    provider: executor.providerId,
    placement: valueLabel(t, 'placement', executor.placement),
  })
}

function sessionDisplayName(t: T, session: WorkspaceSessionItem): string {
  if (session.kind === 'dsh-session') return t('workspaceDshSession')
  return t('workspaceAttemptSession', { number: session.attemptNumber })
}

function sessionStateLabel(t: T, state: string): string {
  const key = `workspaceSessionState.${state}` as Parameters<T>[0]
  const translated = t(key)
  return translated === key ? state : translated
}

function sessionTone(state: string): 'info' | 'neutral' | 'danger' | 'success' {
  if (state === 'running' || state === 'starting') return 'info'
  return 'neutral'
}

function formatSessionExitReason(t: T, reason: string | undefined, workspace: WorkspaceItem): string | undefined {
  if (!reason || reason === 'completed') return undefined
  if (reason === 'dsh-superagent stopped') {
    return workspace.state === 'ended' ? undefined : t('workspaceHostStopped')
  }
  return reason
}

function CopyValue({ value, label }: { value: string; label: string }) {
  const { t } = usePanel()
  const [copied, setCopied] = useState(false)
  const copy = () => {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }).catch(() => {})
  }
  return <span className="dt-ws-copy">
    <span className="dt-mono dt-ws-copy-text" title={value}>{value}</span>
    <button type="button" className="dt-textlink dt-ws-copy-btn" aria-label={label} title={copied ? t('workspaceCopied') : label} onClick={copy}>
      <Icon name={copied ? 'decision' : 'copy'} size={13} />
    </button>
  </span>
}

interface ToolNormalized {
  category: 'command' | 'mcp' | 'file' | 'search' | 'tool'
  name: string
  summary: string
  detail?: string
  output?: string
  status: 'running' | 'done' | 'error'
  exitCode?: number
}

function normalizeToolEntry(entry: TranscriptEntry): ToolNormalized {
  if (entry.tool) return entry.tool
  return { category: 'tool', name: 'Tool', summary: entry.text, status: 'done' }
}

type TurnSegment =
  | { type: 'user'; entry: TranscriptEntry }
  | { type: 'reasoning'; entry: TranscriptEntry }
  | { type: 'tools'; items: TranscriptEntry[] }
  | { type: 'message'; entry: TranscriptEntry }
  | { type: 'warning'; entry: TranscriptEntry }

interface TranscriptTurn {
  key: string
  number: number
  turnId?: string
  status: 'running' | 'done' | 'error'
  errorText?: string
  at?: string
  toolCount: number
  messageCount: number
  segments: TurnSegment[]
}

function settleTurnTools(turn: TranscriptTurn, fallbackStatus: 'done' | 'error'): void {
  for (const seg of turn.segments) {
    if (seg.type !== 'tools') continue
    seg.items = seg.items.map(item => item.tool?.status === 'running'
      ? { ...item, tool: { ...item.tool, status: fallbackStatus } }
      : item)
  }
}

function groupTranscriptTurns(entries: TranscriptEntry[], sessionActive: boolean): TranscriptTurn[] {
  const turns: TranscriptTurn[] = []
  let current: TranscriptTurn | undefined

  const openTurn = (key: string, turnId?: string, at?: string): TranscriptTurn => {
    if (current && current.status === 'running') {
      current.status = 'done'
      settleTurnTools(current, 'done')
    }
    const turn: TranscriptTurn = {
      key,
      number: turns.length + 1,
      ...(turnId ? { turnId } : {}),
      status: 'done',
      ...(at ? { at } : {}),
      toolCount: 0,
      messageCount: 0,
      segments: [],
    }
    turns.push(turn)
    current = turn
    return turn
  }

  for (const entry of entries) {
    const kind = entry.kind
      ?? (entry.role === 'tool' ? 'tool'
        : entry.role === 'system'
          ? (entry.text.startsWith('Turn started:') ? 'turn-start'
            : entry.text.startsWith('Turn ') ? 'turn-end'
            : 'warning')
          : 'message')

    if (kind === 'turn-start') {
      if (entry.turnId && current?.turnId === entry.turnId) continue
      openTurn(entry.id, entry.turnId, entry.at || undefined)
      continue
    }

    if (kind === 'turn-end') {
      if (!current) continue
      const target = current
      const failed = entry.text.startsWith('Turn failed') || entry.text.includes('error') || entry.text.includes('timeout')
      const settledStatus = failed ? 'error' : 'done'
      target.status = settledStatus
      settleTurnTools(target, settledStatus)
      if (failed) target.errorText = entry.text
      continue
    }

    const turnChanged = entry.turnId && current?.turnId && entry.turnId !== current.turnId
    if (!current || turnChanged) {
      openTurn(entry.turnId || entry.id, entry.turnId, entry.at || undefined)
    }
    const target = current!
    if (!target.at && entry.at) target.at = entry.at

    if (entry.role === 'user') {
      target.segments.push({ type: 'user', entry })
    } else if (kind === 'reasoning') {
      target.segments.push({ type: 'reasoning', entry })
    } else if (kind === 'tool' || entry.role === 'tool') {
      target.toolCount++
      const meta = normalizeToolEntry(entry)
      if (meta.status === 'running') target.status = 'running'
      else if (meta.status === 'error' && target.status !== 'running') target.status = 'error'
      const last = target.segments.at(-1)
      if (last?.type === 'tools') last.items.push(entry)
      else target.segments.push({ type: 'tools', items: [entry] })
    } else if (kind === 'warning') {
      target.segments.push({ type: 'warning', entry })
    } else {
      target.messageCount++
      target.segments.push({ type: 'message', entry })
    }
  }

  if (!sessionActive) {
    for (const turn of turns) {
      if (turn.status === 'running') turn.status = 'done'
      settleTurnTools(turn, turn.status === 'error' ? 'error' : 'done')
    }
  }

  return turns
    .filter(turn => turn.segments.length > 0 || Boolean(turn.errorText))
    .map((turn, idx) => ({ ...turn, number: idx + 1 }))
}

function ThinkingBlock({ text }: { text: string }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  return <div className="dt-ws-thought">
    <button type="button" className="dt-ws-thought-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />
      <span>{t('workspaceThinking')}</span>
    </button>
    {open && <div className="dt-ws-thought-body">{text}</div>}
  </div>
}

function ToolStepCard({ entry }: { entry: TranscriptEntry }) {
  const { t } = usePanel()
  const meta = normalizeToolEntry(entry)
  const [open, setOpen] = useState(meta.status === 'error')
  const hasDetails = Boolean(meta.detail || meta.output)
  const categoryKey = `workspaceToolKind.${meta.category}` as Parameters<T>[0]
  const showName = meta.name && meta.name !== 'Shell' && meta.name !== 'Files' && meta.name !== 'Web Search' && meta.name !== 'Tool'
    && meta.name !== meta.summary

  const headerContent = <>
    <StateDot state={meta.status === 'running' ? 'ongoing' : meta.status === 'error' ? 'error' : 'done'} />
    <Tag tone={meta.status === 'error' ? 'danger' : 'neutral'}>{t(categoryKey)}</Tag>
    {showName && <Tag tone="outline">{meta.name}</Tag>}
    <span className="dt-ws-tool-summary" title={meta.summary}>{meta.summary}</span>
    {meta.exitCode !== undefined && meta.exitCode !== 0 && <Tag tone="danger">exit {meta.exitCode}</Tag>}
    {hasDetails && <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />}
  </>

  return <div className="dt-ws-tool">
    {hasDetails ? (
      <button type="button" className="dt-ws-tool-row dt-ws-tool-clickable" aria-expanded={open} onClick={() => setOpen(!open)}>
        {headerContent}
      </button>
    ) : (
      <div className="dt-ws-tool-row">{headerContent}</div>
    )}
    {open && hasDetails && <div className="dt-ws-tool-body">
      {meta.detail && <div>
        <div className="dt-hint">{t('workspaceToolInput')}</div>
        <pre className="dt-ws-pre">{meta.detail}</pre>
      </div>}
      {meta.output && <div>
        <div className="dt-hint">{t('workspaceToolOutput')}</div>
        <pre className="dt-ws-pre">{meta.output}</pre>
      </div>}
    </div>}
  </div>
}

function ToolStepGroup({ items }: { items: TranscriptEntry[] }) {
  const { t } = usePanel()
  const hasActiveOrError = items.some(item => {
    const status = normalizeToolEntry(item).status
    return status === 'running' || status === 'error'
  })
  const collapsible = items.length >= 3 && !hasActiveOrError
  const [expanded, setExpanded] = useState(!collapsible)

  if (!collapsible) {
    return <div className="dt-ws-tools">
      {items.map(item => <ToolStepCard key={item.id} entry={item} />)}
    </div>
  }

  return <div className="dt-ws-tools">
    <button type="button" className="dt-ws-tools-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <StateDot state="done" />
      <span>{t('workspaceToolGroup', { count: items.length })}</span>
      <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={13} />
    </button>
    {expanded && items.map(item => <ToolStepCard key={item.id} entry={item} />)}
  </div>
}

function TurnBlock({
  turn,
  defaultOpen,
  showHeader,
}: {
  turn: TranscriptTurn
  defaultOpen: boolean
  showHeader: boolean
}) {
  const { t } = usePanel()
  const [open, setOpen] = useState(defaultOpen || turn.status !== 'done')

  useEffect(() => {
    if (defaultOpen || turn.status !== 'done') setOpen(true)
  }, [defaultOpen, turn.status])

  return <div className="dt-ws-turn">
    {showHeader && (
      <button type="button" className="dt-ws-turn-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={13} />
        <span>{t('workspaceTurnTitle', { number: turn.number })}</span>
        <Tag tone={turn.status === 'error' ? 'danger' : turn.status === 'running' ? 'info' : 'neutral'}>
          {t(`workspaceToolStatus.${turn.status}` as Parameters<T>[0])}
        </Tag>
        <span className="dt-ws-turn-meta">
          <span>{t('workspaceTurnStepSummary', { tools: turn.toolCount, messages: turn.messageCount })}</span>
          {turn.at && <When at={turn.at} />}
        </span>
      </button>
    )}
    {open && <>
      {turn.segments.map((seg, idx) => {
        if (seg.type === 'user') {
          return <div key={seg.entry.id} className="dt-ws-user">
            <div className="dt-hint">{t('workspaceUserInput')}</div>
            <ClampText text={seg.entry.text} />
          </div>
        }
        if (seg.type === 'reasoning') return <ThinkingBlock key={seg.entry.id} text={seg.entry.text} />
        if (seg.type === 'tools') return <ToolStepGroup key={`tools-${idx}`} items={seg.items} />
        if (seg.type === 'warning') return <p key={seg.entry.id} className="dt-banner">{seg.entry.text}</p>
        return <div key={seg.entry.id} className="dt-ws-msg">
          <MarkdownLite text={seg.entry.text} />
          {seg.entry.at && <div className="dt-ws-msg-foot"><When at={seg.entry.at} /></div>}
        </div>
      })}
      {turn.errorText && <p className="dt-banner dt-danger">{turn.errorText}</p>}
    </>}
  </div>
}

function TranscriptViewer({
  workspace,
  session,
}: {
  workspace: WorkspaceItem
  session: WorkspaceSessionItem | undefined
}) {
  const { t, call, navigate } = usePanel()
  const [earlierEntries, setEarlierEntries] = useState<TranscriptEntry[]>([])
  const [earlierCursor, setEarlierCursor] = useState<string | undefined>(undefined)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [moreError, setMoreError] = useState<string>()
  const [showJumpBottom, setShowJumpBottom] = useState(false)

  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const pendingScrollRef = useRef<'bottom' | 'preserve' | 'auto'>('bottom')
  const prevHeightRef = useRef<{ scrollHeight: number; scrollTop: number } | undefined>(undefined)

  const attemptId = session?.kind === 'hosted-attempt' ? session.id : undefined
  const { data, error } = usePoll(
    () => call('GET tickets/:id/transcript', {
      id: workspace.ticketId,
      query: attemptId ? { attemptId } : undefined,
    }),
    [workspace.ticketId, attemptId ?? 'latest'],
  )

  useEffect(() => {
    setEarlierEntries([])
    setEarlierCursor(undefined)
    setMoreError(undefined)
    setShowJumpBottom(false)
    stickToBottomRef.current = true
    pendingScrollRef.current = 'bottom'
    prevHeightRef.current = undefined
  }, [workspace.ticketId, attemptId])

  useEffect(() => {
    if (earlierEntries.length === 0) setEarlierCursor(data?.nextCursor)
  }, [data?.nextCursor, earlierEntries.length])

  const loadEarlier = async () => {
    if (!earlierCursor || loadingEarlier) return
    setLoadingEarlier(true)
    setMoreError(undefined)
    try {
      const page = await call('GET tickets/:id/transcript', {
        id: workspace.ticketId,
        query: { ...(attemptId ? { attemptId } : {}), cursor: earlierCursor },
      })
      const el = scrollRef.current
      if (el) prevHeightRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
      pendingScrollRef.current = 'preserve'
      setEarlierEntries(prev => {
        const seen = new Set(prev.map(e => e.id))
        return [...page.entries.filter(e => !seen.has(e.id)), ...prev]
      })
      setEarlierCursor(page.nextCursor)
    } catch (failure) {
      pendingScrollRef.current = 'auto'
      prevHeightRef.current = undefined
      setMoreError(errorText(failure))
    } finally {
      setLoadingEarlier(false)
    }
  }

  const baseEntries = data?.entries ?? []
  const seenBase = new Set(baseEntries.map(e => e.id))
  const entries = [...earlierEntries.filter(e => !seenBase.has(e.id)), ...baseEntries]
  const sessionActive = session?.state === 'running' || session?.state === 'starting'
  const turns = groupTranscriptTurns(entries, sessionActive)
  const hasData = Boolean(data)
  const lastEntryId = entries.at(-1)?.id

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const mode = pendingScrollRef.current
    if (mode === 'preserve' && prevHeightRef.current) {
      const delta = el.scrollHeight - prevHeightRef.current.scrollHeight
      el.scrollTop = prevHeightRef.current.scrollTop + delta
      prevHeightRef.current = undefined
      pendingScrollRef.current = 'auto'
      return
    }
    if (mode === 'bottom' || stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight
      if (hasData) pendingScrollRef.current = 'auto'
      setShowJumpBottom(false)
    }
  }, [workspace.ticketId, attemptId, entries.length, lastEntryId, hasData])

  const onTranscriptScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distance <= 48
    stickToBottomRef.current = nearBottom
    setShowJumpBottom(!nearBottom && el.scrollHeight > el.clientHeight + 60)
  }

  const jumpToBottom = () => {
    const el = scrollRef.current
    if (!el) return
    stickToBottomRef.current = true
    el.scrollTop = el.scrollHeight
    setShowJumpBottom(false)
  }
  const status = ticketMark(t, { ...workspace, ended: workspace.ended })
  const exitNote = formatSessionExitReason(t, session?.exitReason, workspace)

  const kvRows: [string, ReactNode][] = [
    ...(workspace.nodeId ? [[t('workspaceNode'), workspace.nodeId] as [string, ReactNode]] : []),
    [t('workspaceDirectory'), workspace.directory
      ? <CopyValue value={workspace.directory} label={t('workspaceCopyPath')} />
      : t('workspaceDirectoryUnknown')],
    ...(session?.nativeThreadId
      ? [[t('workspaceNativeThread'), <CopyValue value={session.nativeThreadId} label={t('workspaceCopyThread')} />] as [string, ReactNode]]
      : []),
  ]

  return <div className="dt-ws-detail">
    <div className="dt-ws-detail-head">
      <div className="dt-ws-title-row">
        <div className="dt-row-title">
          <button type="button" className="dt-textlink" onClick={() => navigate({ page: 'execution', id: workspace.ticketId })}>
            {workspace.ticketTitle}
          </button>
        </div>
        <div className="dt-ws-title-actions">
          {workspace.executor.kind === 'embedded-dsh' && session?.nativeThreadId && (
            <SessionButton variant="outline" sessionId={session.nativeThreadId} label={t('openBuiltinSession')} />
          )}
          <Button variant="ghost" size="sm" icon={<Icon name="external" size={13} />}
            onClick={() => navigate({ page: 'execution', id: workspace.ticketId })}>
            {t('workspaceOpenTicket')}
          </Button>
        </div>
      </div>
      <div className="dt-row-meta">
        <StageMark state={status.dot} icon={status.icon} label={status.label} />
        <Tag tone="neutral">{executorLabel(t, workspace.executor)}</Tag>
        {session && <Tag tone={sessionTone(session.state)}>{sessionDisplayName(t, session)} · {sessionStateLabel(t, session.state)}</Tag>}
      </div>
      <KeyValues rows={kvRows} />
      {exitNote && <p className="dt-banner">{exitNote}</p>}
    </div>

    <Section title={t('executionTranscript')} count={data?.total ?? entries.length}>
      <LoadState error={error} loading={!data} />
      {moreError && <p className="dt-error">{moreError}</p>}
      {data && (turns.length === 0
        ? <Hint>{t('executionTranscriptEmpty')}</Hint>
        : <div className="dt-ws-transcript-wrap">
            <div ref={scrollRef} className="dt-ws-transcript-box" onScroll={onTranscriptScroll}>
              {earlierCursor && <div className="dt-ws-load-earlier">
                <Button variant="outline" size="sm" icon={<Icon name="history" size={14} />} disabled={loadingEarlier}
                  onClick={() => { void loadEarlier() }}>
                  {t('workspaceLoadEarlier')}
                </Button>
              </div>}
              <div className="dt-ws-chat">
                {turns.map((turn, index) => (
                  <TurnBlock
                    key={turn.key}
                    turn={turn}
                    defaultOpen={index === turns.length - 1}
                    showHeader={turns.length > 1 || turn.status === 'error'}
                  />
                ))}
              </div>
            </div>
            {showJumpBottom && (
              <Button variant="outline" size="sm" className="dt-ws-scroll-bottom" icon={<Icon name="chevron-down" size={13} />}
                onClick={jumpToBottom}>
                {t('workspaceScrollBottom')}
              </Button>
            )}
          </div>)}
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
  const [expandedSessions, setExpandedSessions] = useState<Record<string, boolean>>({})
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
    <StatusHead title={t('tab.workspaces')} hint={t('workspacesIntro')} settings="execution" />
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
                  <div className="dt-hint dt-mono dt-ellipsis" title={ws.directory}>{ws.directory || t('workspaceDirectoryUnknown')}</div>
                </button>
                <div className="dt-ws-sessions">
                  {ws.sessions.length === 0 ? <span className="dt-hint">{t('workspaceSessionEmpty')}</span> : (() => {
                    const sessionsOpen = Boolean(expandedSessions[ws.ticketId])
                    const summarySession = (isSelectedWs && activeSession) ? activeSession : ws.sessions[0]!
                    const summaryLabel = ws.sessions.length === 1
                      ? sessionDisplayName(t, summarySession)
                      : t('workspaceSessionsToggle', { count: ws.sessions.length })
                    const summaryState = ws.sessions.length === 1
                      ? sessionStateLabel(t, summarySession.state)
                      : `${sessionDisplayName(t, summarySession)} · ${sessionStateLabel(t, summarySession.state)}`
                    return <>
                      <button type="button" className="dt-ws-sessions-toggle" aria-expanded={sessionsOpen}
                        onClick={() => setExpandedSessions(prev => ({ ...prev, [ws.ticketId]: !prev[ws.ticketId] }))}>
                        <span className="dt-ws-sessions-lead">
                          <Icon name={sessionsOpen ? 'chevron-down' : 'chevron-right'} size={12} />
                          <span>{summaryLabel}</span>
                        </span>
                        <span className="dt-hint">{summaryState}</span>
                      </button>
                      {sessionsOpen && ws.sessions.map(sess => {
                        const isSelectedSess = isSelectedWs && activeSession?.id === sess.id
                        return <button key={sess.id} type="button"
                          className={`dt-ws-session${isSelectedSess ? ' dt-ws-session-active' : ''}`}
                          onClick={() => {
                            setSelectedTicket(ws.ticketId)
                            setSelectedSession(sess.id)
                          }}>
                          <span>{sessionDisplayName(t, sess)}</span>
                          <span className="dt-hint">{sessionStateLabel(t, sess.state)}</span>
                        </button>
                      })}
                    </>
                  })()}
                </div>
              </div>
            })}
          </div>
          <div>
            {activeWorkspace
              ? <TranscriptViewer workspace={activeWorkspace} session={activeSession} />
              : <Hint>{t('workspaceSelectHint')}</Hint>}
          </div>
        </div>
      )}
    </>}
  </>
}
