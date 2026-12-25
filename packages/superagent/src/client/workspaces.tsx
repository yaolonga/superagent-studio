/** Workspaces tab: browse execution workspaces categorized by driver, inspect worker sessions, and view conversational transcripts. */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ApiError, usePoll, type TranscriptEntry, type WorkspaceItem, type WorkspaceSessionItem } from './api.ts'
import { Button, Icon, Pill, StateDot, Tag } from './controls.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { ticketMark } from './marks.ts'
import { ClampText, Hint, LoadState, MarkdownLite, Section, SessionButton, StageMark, StatusHead, When } from './widgets.tsx'
import { SessionMetadata, TranscriptIssue } from './workspaces/session.tsx'
import { WorkspaceTree } from './workspaces/tree.tsx'
import { PageButtons } from './page-buttons.tsx'
import { reuseCompletedTurns } from './workspaces/turn-cache.ts'
import { advanceHistory, prependHistory } from './workspaces/transcript-window.ts'
import { executorLabel, sessionDisplayName, sessionStateLabel, sessionTone } from './workspaces/labels.ts'

type T = ReturnType<typeof usePanel>['t']
const EMPTY_TRANSCRIPT: TranscriptEntry[] = []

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
  /** Stable content signature used to preserve rendered, completed turns between transcript polls. */
  signature: string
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
      signature: '',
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
    .map((turn, idx) => {
      const numbered = { ...turn, number: idx + 1 }
      return { ...numbered, signature: JSON.stringify([numbered.turnId, numbered.status, numbered.errorText,
        numbered.at, numbered.toolCount, numbered.messageCount, numbered.segments]) }
    })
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
const MemoTurnBlock = memo(TurnBlock)

function TranscriptViewer({
  workspace,
  session,
}: {
  workspace: WorkspaceItem
  session: WorkspaceSessionItem | undefined
}) {
  const { t, call, navigate } = usePanel()
  const [history, setHistory] = useState<ReturnType<typeof advanceHistory>>()
  const pendingHistory = useRef<AbortController | undefined>(undefined)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [moreError, setMoreError] = useState<Error>()
  const [showJumpBottom, setShowJumpBottom] = useState(false)

  const scrollRef = useRef<HTMLDivElement>(null)
  const previousTurnsRef = useRef<TranscriptTurn[]>([])
  const stickToBottomRef = useRef(true)
  const pendingScrollRef = useRef<'bottom' | 'preserve' | 'auto'>('bottom')
  const prevHeightRef = useRef<{ scrollHeight: number; scrollTop: number } | undefined>(undefined)

  const attemptId = session?.kind === 'hosted-attempt' ? session.id : undefined
  const settled = session?.hostStop !== 'unconfirmed' && (session?.hostStop === 'confirmed' || workspace.state === 'ended')
    && session?.state !== 'running' && session?.state !== 'starting'
  const { data, error, reload, revoke } = usePoll(
    signal => call('GET tickets/:id/transcript', {
      signal,
      id: workspace.ticketId,
      query: attemptId ? { attemptId } : undefined,
    }),
    [workspace.ticketId, attemptId ?? 'latest'],
    settled ? null : 5000,
  )

  const window = useMemo(() => advanceHistory(history, data, attemptId), [history, data, attemptId])
  const page = window ?? data
  const earlierCursor = page?.nextCursor
  useEffect(() => { if (history !== window) setHistory(window) }, [history, window])
  useEffect(() => () => pendingHistory.current?.abort(), [])
  useEffect(() => {
    if (!data) {
      pendingHistory.current?.abort()
      setLoadingEarlier(false)
      setMoreError(undefined)
    }
  }, [data])

  const loadEarlier = async () => {
    if (!earlierCursor || !page || loadingEarlier) return
    const request = new AbortController()
    pendingHistory.current = request
    setLoadingEarlier(true)
    setMoreError(undefined)
    try {
      const older = await call('GET tickets/:id/transcript', {
        signal: request.signal,
        id: workspace.ticketId,
        query: { ...(attemptId ? { attemptId } : {}), cursor: earlierCursor },
      })
      if (request.signal.aborted) return
      const el = scrollRef.current
      if (el) prevHeightRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
      pendingScrollRef.current = 'preserve'
      setHistory(prependHistory(older, page, attemptId))
    } catch (failure) {
      if (request.signal.aborted) return
      pendingScrollRef.current = 'auto'
      prevHeightRef.current = undefined
      if (failure instanceof ApiError && failure.executionDenied) revoke(failure)
      else setMoreError(failure instanceof Error ? failure : new Error(String(failure)))
    } finally {
      if (!request.signal.aborted) setLoadingEarlier(false)
    }
  }

  const entries = page?.entries ?? EMPTY_TRANSCRIPT
  const sessionActive = session?.state === 'running' || session?.state === 'starting'
  const turns = useMemo(() => {
    const next = reuseCompletedTurns(groupTranscriptTurns(entries, sessionActive), previousTurnsRef.current)
    previousTurnsRef.current = next
    return next
  }, [entries, sessionActive])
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
  const executor = session?.location?.executor ?? workspace.executor

  return <div className="dt-ws-detail">
    <div className="dt-ws-detail-head">
      <div className="dt-ws-title-row">
        <div className="dt-row-title">{workspace.ticketTitle}</div>
        <div className="dt-ws-title-actions">
          {executor.kind === 'embedded-dsh' && session?.nativeThreadId && (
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
        <Tag tone="neutral">{executorLabel(t, executor)}</Tag>
        {session && <Tag tone={sessionTone(session.state)}>{sessionDisplayName(t, session)} · {sessionStateLabel(t, session.state)}</Tag>}
      </div>
      <SessionMetadata workspace={workspace} session={session} />
    </div>

    <Section title={t('executionTranscript')} count={data ? data.total ?? entries.length : undefined}>
      {error ? <TranscriptIssue error={error} reload={reload} /> : <LoadState loading={!data} />}
      {moreError && !error && <TranscriptIssue error={moreError} reload={loadEarlier} />}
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
                  <MemoTurnBlock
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
  const { state } = usePanelData()
  const category = driverFilter || 'all'
  const [page, setPage] = useState({ category, offset: 0 })
  const [expanded, setExpanded] = useState<string>()
  const offset = page.category === category ? page.offset : 0
  const { data: response, error } = usePoll(async signal => ({ category, offset, ticketId, attemptId,
    data: await call('GET workspaces', { signal, query: { driver: category === 'all' ? undefined : category,
      offset: offset || undefined, ticketId, attemptId, expanded } }),
  }), [category, offset, ticketId, attemptId, expanded], 10_000)
  const data = response?.category === category && response.offset === offset ? response.data : undefined
  const items = data?.items ?? []
  const allCount = data?.categories.reduce((sum, cat) => sum + cat.count, 0) || items.length
  const goTo = (category: string, offset: number) => {
    setExpanded(undefined)
    setPage({ category, offset })
    navigate({ page: 'workspaces', ...(category === 'all' ? {} : { query: { driver: category } }) }, true)
  }

  // Never silently show another ticket's transcript when a bookmarked workspace was removed
  // or filtered out. The route is an execution identity, so an unresolved ID must stay explicit.
  const activeWorkspace = ticketId ? items.find(item => item.ticketId === ticketId) : items[0]

  const activeSession = activeWorkspace
    ? attemptId ? activeWorkspace.sessions.find(s => s.id === attemptId) : activeWorkspace.sessions[0]
    : undefined

  const selectWorkspace = (workspace: WorkspaceItem, sessionId?: string) => {
    const selected = sessionId ?? workspace.sessions[0]?.id
    navigate({ page: 'workspaces', id: workspace.ticketId, query: {
      ...(category === 'all' ? {} : { driver: category }),
      ...(selected ? { attempt: selected } : {}),
    } }, true)
  }

  return <div className="dt-ws-shell">
    <div className="dt-ws-topbar">
      <StatusHead title={t('tab.workspaces')} hint={t('workspacesIntro')} settings="execution" />
      {data && (
        <div className="dt-filters dt-ws-filters">
          <Pill active={category === 'all'} onClick={() => goTo('all', 0)}>
            {t('workspaceAll')} ({allCount})
          </Pill>
          {data.categories.map(cat => <Pill key={cat.key} active={category === cat.key}
            onClick={() => goTo(cat.key, 0)}>
            {executorLabel(t, cat)} ({cat.count})
          </Pill>)}
        </div>
      )}
    </div>
    <LoadState error={error} loading={!data} />
    {data && (
      <div className="dt-ws-layout">
        <div className="dt-ws-list">
          <WorkspaceTree items={items} total={data.total ?? items.length} masterSessionId={state?.masterId}
            activeWorkspace={activeWorkspace} activeSession={activeSession} onSelect={selectWorkspace}
            expanded={expanded} onExpand={setExpanded} />
          <PageButtons offset={data.offset ?? 0} limit={data.limit ?? 20} total={data.total ?? items.length}
            onPage={offset => goTo(category, offset)} />
        </div>
        <div className="dt-ws-detail-pane">
          {(!activeWorkspace || !activeSession) && (response?.ticketId !== ticketId || response?.attemptId !== attemptId)
            ? <Hint>{t('loading')}</Hint>
            : activeWorkspace
            ? attemptId && !activeSession
              ? <Hint>{t('workspaceAttemptMissing')}</Hint>
              : <TranscriptViewer key={JSON.stringify([activeWorkspace.ticketId, activeSession?.id])} workspace={activeWorkspace} session={activeSession} />
            : <Hint>{ticketId ? t('workspaceTicketMissing') : t('workspaceSelectHint')}</Hint>}
        </div>
      </div>
    )}
  </div>
}
