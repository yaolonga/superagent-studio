/** Display the selected attempt's location and distinguish a failed transcript read from an execution error. */
import { useState, type ReactNode } from 'react'
import { ApiError, type WorkspaceItem, type WorkspaceSessionItem } from '../api.ts'
import { Icon } from '../controls.tsx'
import { usePanel } from '../provider.tsx'
import { KeyValues } from '../widgets.tsx'

type T = ReturnType<typeof usePanel>['t']

export function directoryHint(t: T, session?: WorkspaceSessionItem): string {
  return session?.state === 'starting' || session?.state === 'running'
    ? t('workspaceDirectoryPending') : t('workspaceDirectoryUnknown')
}

function exitNote(t: T, workspace: WorkspaceItem, session?: WorkspaceSessionItem) {
  if (session?.hostStop === 'unconfirmed') return t('workspaceStopUnconfirmed')
  if (session?.hostStop === 'confirmed' || (!session?.location && session?.exitReason === 'dsh-superagent stopped')) {
    return workspace.state === 'ended' ? undefined : t('workspaceHostStopped')
  }
  return session?.exitReason === 'completed' ? undefined : session?.exitReason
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

export function SessionMetadata({ workspace, session }: { workspace: WorkspaceItem; session?: WorkspaceSessionItem }) {
  const { t } = usePanel()
  const { executor, nodeId, directory } = session?.location ?? workspace
  const note = exitNote(t, workspace, session)
  const rows: [string, ReactNode][] = []
  if (nodeId) rows.push([t('workspaceNode'), nodeId])
  rows.push([executor.placement === 'remote' ? t('workspaceRemoteDirectory') : t('workspaceDirectory'), directory
    ? <CopyValue value={directory} label={t('workspaceCopyPath')} /> : directoryHint(t, session)])
  if (session?.nativeThreadId) rows.push([t('workspaceNativeThread'), <CopyValue value={session.nativeThreadId} label={t('workspaceCopyThread')} />])
  return <>
    <KeyValues rows={rows} />
    {note && <p className="dt-banner">{note}</p>}
  </>
}

function readMessage(t: T, error: Error) {
  if (error instanceof ApiError) {
    switch (error.details.executionCode) {
      case 'EXECUTION_RUN_NOT_FOUND': case 'OWNERSHIP_NOT_FOUND': return t('workspaceOwnerMissing')
      case 'NODE_UNAVAILABLE': return t('workspaceNodeOffline')
      case 'REQUEST_TIMEOUT': return t('workspaceReadTimeout')
    }
    if (error.executionDenied) return t('workspaceAccessDenied')
    if (error.details.unreachable || error.details.user || error.details.setup) return error.message
  }
  return t('workspaceReadFailed')
}

export function TranscriptIssue({ error, reload }: { error: Error; reload: () => Promise<void> }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const denied = error instanceof ApiError && error.executionDenied
  const code = error instanceof ApiError ? error.details.executionCode : undefined
  const diagnostic = code && !error.message.startsWith(code) ? `${code}\n${error.message}` : error.message
  const message = readMessage(t, error)
  return <div role="status">
    <div className="dt-actions">
      <span className={denied ? 'dt-hint' : 'dt-error'}>{message}</span>
      {!denied && <button type="button" className="dt-textlink" disabled={loading} onClick={() => {
        setLoading(true)
        void reload().finally(() => setLoading(false))
      }}>{t('workspaceReloadTranscript')}</button>}
      {diagnostic !== message && <button type="button" className="dt-textlink" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t('workspaceReadDetails')} <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
      </button>}
    </div>
    {open && <pre className="dt-ws-pre">{diagnostic}</pre>}
  </div>
}
