import {
  MessagePrimitive,
  useAuiState,
} from '@assistant-ui/react'
import { type CodeHeaderProps, MarkdownTextPrimitive } from '@assistant-ui/react-markdown'
import type {
  AssistantApproval,
  AssistantMessage,
  AssistantToolCallRecord,
} from '@shared/assistant'
import { createContext, useContext, useEffect, useState } from 'react'
import remarkGfm from 'remark-gfm'
import { copyToClipboard } from '../../api/client'
import { Icon } from '../Icons'
import {
  APPROVAL_ACTION_LABEL,
  APPROVAL_STATUS_META,
  type AssistantProjectRef,
  CALLBACK_KIND_LABEL,
  STREAM_USER_ID,
  TOOL_LABEL,
  TOOL_STATUS_META,
  formatArgsPreview,
  formatBytes,
  formatDuration,
  formatProjectStateLabel,
  formatTokens,
  safeLinkUrl,
} from './assistantHelpers'
import { describeUiAction } from './ui-actions'

export interface AssistantViewContextValue {
  messagesById: Map<string, AssistantMessage>
  approvalsById: Map<string, AssistantApproval>
  toolRecordsById: Map<string, AssistantToolCallRecord>
  projectsById: Map<string, AssistantProjectRef>
  decidingId: string | null
  enablingProjectId: string | null
  streaming: boolean
  streamingAssistantId?: string
  onDecideApproval(id: string, decision: 'approve' | 'reject'): void
  onEnableStudioSource(projectId: string): void
  onOpenProjectTickets(projectId: string): void
  onResendUser(message: AssistantMessage): void
  onRegenerateAssistant(assistantMessageId: string): void
  onCopyText(text: string): void
}

export const AssistantViewContext = createContext<AssistantViewContextValue>({
  messagesById: new Map(),
  approvalsById: new Map(),
  toolRecordsById: new Map(),
  projectsById: new Map(),
  decidingId: null,
  enablingProjectId: null,
  streaming: false,
  onDecideApproval: () => {},
  onEnableStudioSource: () => {},
  onOpenProjectTickets: () => {},
  onResendUser: () => {},
  onRegenerateAssistant: () => {},
  onCopyText: () => {},
})

export function MarkdownCodeHeader({ language, code }: CodeHeaderProps) {
  const [copied, setCopied] = useState(false)
  const handleCopy = () => {
    void copyToClipboard(code).then((ok) => {
      if (!ok) return
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    })
  }
  return (
    <div className="studio-aui-code-head">
      <span>{language || 'text'}</span>
      <button type="button" onClick={handleCopy} aria-label="复制代码">
        <Icon name={copied ? 'check' : 'copy'} size={12} />
        {copied ? '已复制' : '复制'}
      </button>
    </div>
  )
}

export const MARKDOWN_COMPONENTS = {
  CodeHeader: MarkdownCodeHeader,
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
    const safe = safeLinkUrl(href)
    if (!safe) return <span>{children}</span>
    const internal = safe.startsWith('#/')
    return (
      <a href={safe} target={internal ? undefined : '_blank'} rel={internal ? undefined : 'noreferrer noopener'}>
        {children}
      </a>
    )
  },
}

export function AssistantMarkdownText() {
  return (
    <MarkdownTextPrimitive
      className="studio-aui-md"
      remarkPlugins={[remarkGfm]}
      components={MARKDOWN_COMPONENTS}
    />
  )
}

export function ThinkingBlock({
  text,
  durationMs,
  active,
}: {
  text: string
  durationMs?: number
  active: boolean
}) {
  const [expanded, setExpanded] = useState(active)
  useEffect(() => {
    if (active) setExpanded(true)
    else setExpanded(false)
  }, [active])

  return (
    <div className="studio-codex-tool-group is-single">
      <div className="studio-codex-tool-row" data-expanded={expanded}>
        <button
          type="button"
          className="studio-codex-tool-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="studio-codex-tool-glyph" aria-hidden="true">
            {active ? <span className="studio-aui-tool-spin" /> : <Icon name="brain" size={12} />}
          </span>
          <span className="studio-codex-tool-name">{active ? '正在思考…' : '思考过程'}</span>
          <span className="studio-aui-tool-spacer" />
          {!active && durationMs !== undefined ? (
            <span className="studio-codex-tool-time">{formatDuration(durationMs)}</span>
          ) : null}
          <span className="studio-codex-tool-caret" aria-hidden="true">
            <Icon name="caret" size={11} />
          </span>
        </button>
        {expanded ? <div className="studio-codex-think-body">{text}</div> : null}
      </div>
    </div>
  )
}

export function ToolCallItemRow({ call }: { call: AssistantToolCallRecord }) {
  const [expanded, setExpanded] = useState(false)
  const status = call.status
  const meta = TOOL_STATUS_META[status]
  const label = call.summary || TOOL_LABEL[call.name] || call.name
  const preview = formatArgsPreview(call.args)
  const outputText = call.resultPreview ?? ''
  const hasDetail = Object.keys(call.args ?? {}).length > 0 || Boolean(outputText)

  return (
    <div className={`studio-codex-tool-row is-${meta.tone}`} data-expanded={expanded}>
      <button
        type="button"
        className="studio-codex-tool-btn"
        disabled={!hasDetail}
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="studio-codex-tool-glyph" aria-hidden="true">
          {status === 'running' ? (
            <span className="studio-aui-tool-spin" />
          ) : status === 'ok' ? (
            <Icon name="check" size={12} />
          ) : status === 'pending_approval' ? (
            <Icon name="doctor" size={12} />
          ) : (
            <Icon name="close" size={12} />
          )}
        </span>
        <span className="studio-codex-tool-name">{label}</span>
        {preview ? <code className="studio-codex-tool-arg">{preview}</code> : null}
        <span className="studio-aui-tool-spacer" />
        {status === 'pending_approval' || status === 'blocked' || status === 'error' ? (
          <span className={`studio-codex-tool-flag is-${meta.tone}`}>{meta.label}</span>
        ) : null}
        {call.durationMs !== undefined ? (
          <span className="studio-codex-tool-time">{formatDuration(call.durationMs)}</span>
        ) : null}
        {hasDetail ? (
          <span className="studio-codex-tool-caret" aria-hidden="true">
            <Icon name="caret" size={11} />
          </span>
        ) : null}
      </button>

      {expanded && hasDetail ? (
        <div className="studio-codex-tool-detail">
          {Object.keys(call.args ?? {}).length > 0 ? (
            <div className="studio-aui-tool-section">
              <span className="studio-aui-tool-sec-label">参数</span>
              <pre>{JSON.stringify(call.args, null, 2)}</pre>
            </div>
          ) : null}
          {outputText ? (
            <div className="studio-aui-tool-section">
              <span className="studio-aui-tool-sec-label">
                {status === 'blocked' || status === 'pending_approval' ? '审批 / 拦截说明' : '返回结果'}
              </span>
              <pre>{outputText}</pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function ToolTraceGroup({ calls }: { calls: AssistantToolCallRecord[] }) {
  const runningCall = calls.find((call) => call.status === 'running')
  const [groupOpen, setGroupOpen] = useState(false)

  if (calls.length === 1) {
    return (
      <div className="studio-codex-tool-group is-single">
        <ToolCallItemRow call={calls[0]!} />
      </div>
    )
  }

  const totalMs = calls.reduce((sum, call) => sum + (call.durationMs ?? 0), 0)
  const pendingCount = calls.filter((call) => call.status === 'pending_approval').length
  const issueCount = calls.filter((call) => call.status === 'error' || call.status === 'blocked').length
  const summaryText = runningCall
    ? `正在执行 ${runningCall.summary || TOOL_LABEL[runningCall.name] || runningCall.name}（${calls.filter((c) => c.status !== 'running').length}/${calls.length}）`
    : `已执行 ${calls.length} 项操作${pendingCount ? ` · ${pendingCount} 项待审批` : ''}${issueCount ? ` · ${issueCount} 项异常` : ''}`

  return (
    <div className="studio-codex-tool-group" data-expanded={groupOpen}>
      <button
        type="button"
        className="studio-codex-tool-summary"
        aria-expanded={groupOpen}
        onClick={() => setGroupOpen((prev) => !prev)}
      >
        <span className="studio-codex-tool-glyph" aria-hidden="true">
          {runningCall ? (
            <span className="studio-aui-tool-spin" />
          ) : (
            <Icon name="terminal" size={12} />
          )}
        </span>
        <span className="studio-codex-tool-summary-text">{summaryText}</span>
        <span className="studio-aui-tool-spacer" />
        {!runningCall && totalMs > 0 ? (
          <span className="studio-codex-tool-time">{formatDuration(totalMs)}</span>
        ) : null}
        <span className="studio-codex-tool-caret" aria-hidden="true">
          <Icon name="caret" size={11} />
        </span>
      </button>
      {groupOpen ? (
        <div className="studio-codex-tool-list">
          {calls.map((call) => (
            <ToolCallItemRow key={call.id} call={call} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function UserMessageView() {
  const messageId = useAuiState((state) => state.message.id)
  const { messagesById, streaming, onResendUser, onCopyText } = useContext(AssistantViewContext)
  const original = messagesById.get(messageId)
  const attachments = original?.attachments ?? []

  return (
    <MessagePrimitive.Root className="studio-codex-msg is-user">
      {attachments.length ? (
        <div className="studio-codex-msg-atts">
          {attachments.map((att) =>
            att.kind === 'image' ? (
              <img
                key={att.id}
                src={`data:${att.mimeType};base64,${att.data}`}
                alt={att.name}
                title={att.name}
                className="studio-codex-att-img"
              />
            ) : (
              <span key={att.id} className="studio-codex-att-chip" title={att.name}>
                <Icon name="file" size={11} />
                <span>{att.name}</span>
              </span>
            ),
          )}
        </div>
      ) : null}
      <div className="studio-codex-user-bubble">
        <MessagePrimitive.Parts />
      </div>
      {original && messageId !== STREAM_USER_ID ? (
        <div className="studio-codex-msg-actions">
          <button
            type="button"
            title="复制"
            aria-label="复制消息"
            onClick={() => onCopyText(original.text)}
          >
            <Icon name="copy" size={12} />
          </button>
          <button
            type="button"
            title="重发这条消息"
            aria-label="重发消息"
            disabled={streaming}
            onClick={() => onResendUser(original)}
          >
            <Icon name="refresh" size={12} />
          </button>
        </div>
      ) : null}
    </MessagePrimitive.Root>
  )
}

export function AssistantMessageView() {
  const messageId = useAuiState((state) => state.message.id)
  const isRunning = useAuiState((state) => state.message.status?.type === 'running')
  const hasContent = useAuiState((state) => state.message.content.length > 0)
  const {
    messagesById,
    approvalsById,
    projectsById,
    decidingId,
    enablingProjectId,
    streaming,
    streamingAssistantId,
    onDecideApproval,
    onEnableStudioSource,
    onOpenProjectTickets,
    onRegenerateAssistant,
    onCopyText,
  } = useContext(AssistantViewContext)

  const original = messagesById.get(messageId)
  const thinkingActive = Boolean(original?.thinking && streamingAssistantId === messageId && !original.text)
  const callback = original?.callback
  const artifactUrl = safeLinkUrl(callback?.artifact?.url)
  const [downloadingArtifact, setDownloadingArtifact] = useState(false)
  const [artifactError, setArtifactError] = useState('')
  const downloadArtifact = async () => {
    if (!artifactUrl || !callback?.artifact) return
    setArtifactError('')
    setDownloadingArtifact(true)
    try {
      const response = await fetch(artifactUrl, {
        headers: { 'x-orchestrator-request': '1' },
      })
      if (!response.ok) {
        const body = await response.json().catch(() => ({} as { error?: string }))
        throw new Error(body.error || `HTTP ${response.status}`)
      }
      const blob = await response.blob()
      const objectUrl = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = callback.artifact.fileName
      link.click()
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
    } catch (error) {
      setArtifactError(error instanceof Error ? error.message : String(error))
    } finally {
      setDownloadingArtifact(false)
    }
  }
  const resolveProjectLabel = (projectId: string, fallback?: string) => {
    const found = projectsById.get(projectId)
    return found?.alias || fallback || projectId
  }

  return (
    <MessagePrimitive.Root className="studio-codex-msg is-assistant">
      <div className="studio-codex-assistant-body">
        {callback ? (
          <div className="studio-assistant-callback">
            <div className="studio-assistant-callback-meta">
              <span className="studio-assistant-callback-tag">{CALLBACK_KIND_LABEL[callback.kind] ?? callback.kind}</span>
              <span title={callback.projectId}>{resolveProjectLabel(callback.projectId)}</span>
              {callback.ticketId ? <code className="is-mono">#{callback.ticketId}</code> : null}
              {callback.studioReceipt ? (
                <span>{callback.studioReceipt.received === callback.studioReceipt.expected
                  ? 'Studio 已收齐结果'
                  : `Studio 已收正文 · 产物 ${callback.studioReceipt.received}/${callback.studioReceipt.expected}`}</span>
              ) : null}
              <span className="studio-aui-tool-spacer" />
              <button
                type="button"
                className="studio-assistant-callback-link"
                onClick={() => onOpenProjectTickets(callback.projectId)}
              >
                查看工单
              </button>
            </div>
            <MessagePrimitive.Parts
              components={{
                Text: AssistantMarkdownText,
                tools: {
                  Fallback: () => null,
                },
              }}
            />
            {callback.artifact && artifactUrl ? (
              <>
                <button
                  type="button"
                  className="studio-assistant-callback-artifact"
                  disabled={downloadingArtifact}
                  onClick={() => void downloadArtifact()}
                >
                  <Icon name="file" size={12} />
                  <span>{callback.artifact.fileName}</span>
                  <span className="studio-codex-tool-time">{formatBytes(callback.artifact.size)}</span>
                </button>
                {artifactError ? (
                  <p role="alert" className="studio-assistant-error">下载失败：{artifactError}</p>
                ) : null}
              </>
            ) : null}
          </div>
        ) : (
          <>
            {original?.thinking ? (
              <ThinkingBlock
                text={original.thinking}
                durationMs={original.thinkingDurationMs}
                active={thinkingActive}
              />
            ) : null}

            {original?.toolCalls?.length ? (
              <ToolTraceGroup calls={original.toolCalls} />
            ) : null}

            <MessagePrimitive.Parts
              components={{
                Text: AssistantMarkdownText,
                tools: {
                  Fallback: () => null,
                },
              }}
            />
          </>
        )}

        {isRunning && !hasContent && !original?.thinking ? (
          <div className="studio-codex-thinking-line">
            <span className="studio-aui-tool-spin" />
            <span>正在处理…</span>
          </div>
        ) : null}

        {original?.uiActions?.length ? (
          <div className="studio-assistant-ui-tags">
            {original.uiActions.map((action, idx) => (
              <span key={idx}>{describeUiAction(action)}</span>
            ))}
          </div>
        ) : null}

        {original?.screenshots?.length ? (
          <div className="studio-assistant-screenshots">
            {original.screenshots.map((shot) => (
              <a
                key={shot.id}
                href={shot.url}
                target="_blank"
                rel="noopener noreferrer"
                className="studio-assistant-shot-card"
                title={`在新标签查看原图（${shot.route} · ${shot.width}×${shot.height}）`}
              >
                <img src={shot.url} alt={`页面截图 ${shot.route}`} loading="lazy" />
                <div className="studio-assistant-shot-meta">
                  <span className="mono">{shot.route}</span>
                  <span>
                    {shot.width}×{shot.height} · {Math.max(1, Math.round(shot.size / 1024))} KB
                  </span>
                </div>
              </a>
            ))}
          </div>
        ) : null}

        {(original?.approvalIds ?? []).map((id) => {
          const approval = approvalsById.get(id)
          if (!approval) return null
          const meta = APPROVAL_STATUS_META[approval.status]
          const displayName = resolveProjectLabel(approval.projectId, approval.projectName)
          const liveState = projectsById.get(approval.projectId)?.health.state
          const beforeState = approval.expectedState
          const afterState = approval.status === 'pending' ? undefined : (liveState || approval.resultState)
          const isGlobalOp = approval.projectId === 'global'
          const title = approval.operation?.label || APPROVAL_ACTION_LABEL[approval.action]
          const isDestructive = Boolean(approval.operation?.destructive)
          return (
            <div key={approval.id} className="studio-assistant-approval">
              <div className="studio-assistant-approval-head">
                <strong>{title}</strong>
                <div className="row" style={{ gap: 6 }}>
                  {approval.shortCode && approval.status === 'pending' ? (
                    <span className="studio-res-pill mono" title="在 IM 中可回复：确认 短码">
                      {approval.shortCode}
                    </span>
                  ) : null}
                  <span className="studio-status" data-tone={meta.tone}>
                    {meta.label}
                  </span>
                </div>
              </div>
              <dl>
                <div>
                  <dt>{isGlobalOp ? '作用范围' : '项目'}</dt>
                  <dd title={isGlobalOp ? undefined : approval.projectId}>{displayName}</dd>
                </div>
                {!isGlobalOp && (beforeState || afterState) ? (
                  <div>
                    <dt>{approval.status === 'pending' ? '当前状态' : afterState ? '状态变化' : '执行前'}</dt>
                    <dd>
                      {approval.status === 'pending'
                        ? formatProjectStateLabel(liveState || beforeState)
                        : afterState && beforeState && afterState !== beforeState
                          ? `${formatProjectStateLabel(beforeState)} → ${formatProjectStateLabel(afterState)}`
                          : formatProjectStateLabel(afterState || beforeState)}
                    </dd>
                  </div>
                ) : null}
                {(approval.operation?.summary ?? []).map((row, idx) => (
                  <div key={`${row.key}-${idx}`}>
                    <dt>{row.key}</dt>
                    <dd>{row.value}</dd>
                  </div>
                ))}
                <div>
                  <dt>原因</dt>
                  <dd>{approval.reason}</dd>
                </div>
                {approval.dispatchPayload?.title ? (
                  <div>
                    <dt>任务标题</dt>
                    <dd>{approval.dispatchPayload.title}</dd>
                  </div>
                ) : null}
                {approval.dispatchPayload?.attachmentSource ? (
                  <div>
                    <dt>随附文件</dt>
                    <dd>{approval.dispatchPayload.attachmentSource.names.join('、')}</dd>
                  </div>
                ) : null}
                {approval.dispatchPayload?.text ? (
                  <div>
                    <dt>交接内容</dt>
                    <dd className="studio-assistant-dispatch-preview">{approval.dispatchPayload.text}</dd>
                  </div>
                ) : null}
              </dl>
              {approval.resultMessage ? (
                <p className="studio-assistant-approval-result">{approval.resultMessage}</p>
              ) : null}
              {approval.status === 'failed'
                && approval.action === 'task_dispatch'
                && approval.resultMessage?.includes('Studio 助手') ? (
                <div className="studio-assistant-approval-actions">
                  <button
                    type="button"
                    className="sm"
                    disabled={enablingProjectId === approval.projectId}
                    onClick={() => onEnableStudioSource(approval.projectId)}
                  >
                    {enablingProjectId === approval.projectId ? '正在启用…' : '启用 Studio 助手来源'}
                  </button>
                </div>
              ) : null}
              {approval.status === 'pending' ? (
                <div className="studio-assistant-approval-actions">
                  <button
                    type="button"
                    className="sm"
                    disabled={decidingId === approval.id}
                    onClick={() => onDecideApproval(approval.id, 'reject')}
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    className={isDestructive ? 'sm danger' : 'sm primary'}
                    disabled={decidingId === approval.id}
                    onClick={() => onDecideApproval(approval.id, 'approve')}
                  >
                    {decidingId === approval.id ? '执行中…' : isDestructive ? '确认删除' : '确认执行'}
                  </button>
                </div>
              ) : null}
            </div>
          )
        })}

        {original && !isRunning && original.text ? (
          <div className="studio-codex-msg-actions">
            <button
              type="button"
              title="复制回答"
              aria-label="复制回答"
              onClick={() => onCopyText(original.text)}
            >
              <Icon name="copy" size={12} />
            </button>
            <button
              type="button"
              title="重新生成"
              aria-label="重新生成"
              disabled={streaming}
              onClick={() => onRegenerateAssistant(original.id)}
            >
              <Icon name="refresh" size={12} />
            </button>
            {original.usage ? (
              <span className="studio-codex-usage-mini">
                {formatTokens(original.usage.totalTokens)} tok
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </MessagePrimitive.Root>
  )
}
