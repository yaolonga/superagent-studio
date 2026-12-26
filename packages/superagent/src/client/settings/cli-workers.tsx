/** The same selector is used for local CLI discovery and a connected AgentHost's inventory. */
import { useRef, type ReactNode } from 'react'
import type { AgentOptionEditor } from '@superagent-studio/contracts/agent-defaults'
import type { LocalProviderStatus } from '@superagent-studio/agent-host/providers/shared/registration'
import { cliIcons, cliTitle } from '@superagent-studio/agent-host/providers/shared/cli-presentation'
import { usePoll } from '../api.ts'
import { Button, Icon, Tag } from '../controls.tsx'
import { usePanel } from '../provider.tsx'
import { translateKey } from '../text.ts'
import { Hint, KeyValues, LoadState, Section } from '../widgets.tsx'

/** Manual refresh invalidates the displayed inventory if it fails. Routine polls read the cache. */
export function useRuntimeProbe<T>(load: (options?: { query: { refresh: '1' } }) => Promise<T>) {
  const requested = useRef(false)
  const { data, error, reload } = usePoll(() => {
    const refresh = requested.current
    requested.current = false
    return load(refresh ? { query: { refresh: '1' } } : undefined)
  }, [])
  const recheck = () => {
    requested.current = true
    return reload()
  }
  return { data: error ? undefined : data, error, recheck }
}

export function CliIcon({ id, size = 20 }: { id: string; size?: number }) {
  return <img className="dt-cli-icon" src={cliIcons.get(id) ?? cliIcons.get('default')} alt="" width={size} height={size} />
}

interface Choice {
  id: string
  title?: string
  available: boolean
  version?: string
  error?: string
}

export function CliSelector({ choices, selected, disabled, onSelect, loading, error, refresh }: {
  choices: Choice[]
  selected: string
  disabled: boolean
  onSelect: (id: string) => void
  loading?: boolean
  error?: Error
  refresh?: () => void
}) {
  const { t } = usePanel()
  const preferred = choices.find(item => item.id === selected)
  const visible = choices.filter(choice => choice.available || choice.id === selected)
  const missing = choices.filter(choice => !choice.available && choice.id !== selected)
  const availableCount = choices.filter(choice => choice.available).length
  const render = ({ id, title, available, version, error }: Choice) => <button type="button" key={id} data-provider={id}
    className="dt-cli-choice" aria-label={title || cliTitle(id)} aria-pressed={selected === id}
    disabled={disabled || !available} onClick={() => onSelect(id)}>
    <CliIcon id={id} size={24} />
    <span className="dt-cli-name"><strong>{title || cliTitle(id)}</strong>
      {version && <small>{version}</small>}{error && <small>{error}</small>}
    </span>
    {!available && <Tag tone="warning">{t('acpCliUnavailable')}</Tag>}
  </button>
  return <div className="dt-cli-list">
    <div className="dt-subhead">
      <span className="dt-section-title">
        <span>{t('nodeExecutor')}</span>
        <span className="dt-count">{availableCount} / {choices.length}</span>
      </span>
      {refresh && <Button variant="outline" size="sm" icon={<Icon name="refresh" size={13} />} onClick={refresh}>{t('acpCliRefresh')}</Button>}
    </div>
    <Hint>{t('nodeExecutorHint')}{refresh ? ` ${t('acpCliProbeHint')}` : ''}</Hint>
    <LoadState error={error} loading={!!loading} compact />
    <div className="dt-cli-grid" role="group" aria-label={t('nodeExecutor')}>
      {visible.map(render)}
      {selected && !preferred && !loading && render({ id: selected, available: false })}
    </div>
    {!loading && selected && !preferred?.available && <Hint>{t('acpCliUnavailableHint')}</Hint>}
    {!loading && !choices.length && !selected && !error && <Hint>{t('acpCliEmpty')}</Hint>}
    {!!missing.length && <details className="dt-cli-more">
      <summary>{t('acpCliMissing', { count: missing.length })}</summary>
      <div className="dt-cli-grid">{missing.map(render)}</div>
    </details>}
  </div>
}

export function LocalProviderDetails({ provider, section, recheck }: {
  provider: LocalProviderStatus; section?: AgentOptionEditor['runtimeSection']; recheck: () => void
}) {
  const { t } = usePanel()
  const tone = provider.state === 'available' ? 'success' : provider.state === 'misconfigured' ? 'danger' : 'warning'
  const status = <Tag tone={tone}>{t(`codexState.${provider.state}`)}</Tag>
  const content = <div className="dt-kv-stack">
    {section && <div className="dt-row-meta">{status}<Button size="sm" variant="outline" onClick={recheck}>{t('codexRecheck')}</Button></div>}
    <KeyValues rows={[
      ...(!section ? [[t('acpCliStatus'), status], [t('acpCliId'), <span className="dt-mono">{provider.id}</span>]] as [string, ReactNode][] : []),
      [t('codexSourceLabel'), t(`codexSource.${provider.source}`)],
      ...(provider.binaryPath ? [[t('codexPathLabel'), <span className="dt-mono">{provider.binaryPath}</span>] as [string, ReactNode]] : []),
      ...(provider.binaryVersion ? [[t('codexVersionLabel'), <span className="dt-mono">{provider.binaryVersion}</span>] as [string, ReactNode]] : []),
      ...(section ? [[t('codexAuthLabel'), translateKey(t, `${section.authLabel}.${provider.authentication}`)]] as [string, string][] : []),
    ]} />
    {provider.detail && <Hint>{provider.detail}</Hint>}
  </div>
  return section ? <Section title={translateKey(t, section.title)} hint={translateKey(t, section.hint)}>{content}</Section> : content
}
