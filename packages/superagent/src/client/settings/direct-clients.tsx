import { useMemo } from 'react'
import { remoteClientEndpoints, remoteClientUrlKey, type RemoteClientEndpoint, type RemoteClientStatus } from '@superagent-studio/contracts/connection-config'
import { usePoll } from '../api.ts'
import { Button, Icon, Input, Switch, Tag } from '../controls.tsx'
import { usePanel } from '../provider.tsx'
import { Field } from '../settings-kit.tsx'
import type { T } from '../text.ts'
import { Hint } from '../widgets.tsx'

/** Secrets live only in the mounted form state. The draft serializer below removes them. */
export type DirectClientDraft = { url: string; enabled: boolean; token?: string; clearToken?: boolean }
export type SavedDirectClient = Pick<RemoteClientEndpoint, 'url' | 'enabled'> & { hasToken: boolean }

export function directClientDrafts(saved: readonly Pick<RemoteClientEndpoint, 'url' | 'enabled'>[]): DirectClientDraft[] {
  return saved.map(client => ({ url: client.url, enabled: client.enabled }))
}

/** Do not put write-only credentials in the session draft. The saved settings are the fallback for unchanged URLs. */
export function persistDirectClients<V extends { remoteServer: { clients?: DirectClientDraft[]; endpointUrl?: string; clientToken?: string } }>(value: V): V {
  const { endpointUrl, clientToken: _clientToken, ...remoteServer } = value.remoteServer
  // A tab can still have a draft from before the single endpoint became an array.
  const clients = remoteServer.clients ?? directClientDrafts(remoteClientEndpoints({ endpointUrl }))
  return {
    ...value,
    remoteServer: {
      ...remoteServer,
      clients: clients.map(({ url, enabled, clearToken }) => ({ url, enabled, ...(clearToken ? { clearToken: true } : {}) })),
    },
  }
}

export function directClientsChanged(clients: DirectClientDraft[], saved: readonly SavedDirectClient[]): boolean {
  return clients.length !== saved.length || clients.some(({ url, enabled, token, clearToken }, index) => {
    const previous = saved[index]
    return !previous || url.trim() !== previous.url || enabled !== previous.enabled || !!token?.trim() || !!clearToken
  })
}

/** Each saved address maps to exactly one credential and one status slot. Never guess on duplicate URLs. */
function clientIndices(clients: readonly { url: string }[]) {
  const indices = new Map<string, number>()
  clients.forEach((client, index) => {
    const key = remoteClientUrlKey(client.url)
    if (key) indices.set(key, indices.has(key) ? -1 : index)
  })
  return indices
}

function clientRows(t: T, clients: DirectClientDraft[], saved: readonly SavedDirectClient[]) {
  const savedIndices = clientIndices(saved)
  const draftIndices = clientIndices(clients)
  return clients.map(client => {
    const key = remoteClientUrlKey(client.url)
    const error = !key ? t('remoteClientInvalid') : draftIndices.get(key) === -1 ? t('remoteClientDuplicate') : undefined
    const savedIndex = key && !error ? savedIndices.get(key) ?? -1 : -1
    return { client, error, savedIndex, previous: saved[savedIndex] }
  })
}

export function directClientValues(t: T, clients: DirectClientDraft[], saved: readonly SavedDirectClient[]) {
  return clientRows(t, clients, saved).map(({ client, error }, index) => {
    if (error) throw new Error(`${t('remoteClientNumber', { number: index + 1 })} · ${error}`)
    const token = client.clearToken ? '' : client.token?.trim() || undefined
    return { url: client.url.trim(), enabled: client.enabled, ...(token === undefined ? {} : { token }) }
  })
}

function DirectClientRow({ client, index, saved, status, disabled, error, onChange, onRemove }: {
  client: DirectClientDraft
  index: number
  saved?: SavedDirectClient
  status?: RemoteClientStatus
  disabled: boolean
  error?: string
  onChange: (client: DirectClientDraft) => void
  onRemove: () => void
}) {
  const { t } = usePanel()
  const setUrl = (url: string) => {
    const nextKey = remoteClientUrlKey(url)
    if (nextKey && nextKey === remoteClientUrlKey(client.url)) onChange({ ...client, url })
    else {
      const { token: _token, clearToken: _clearToken, ...rest } = client
      onChange({ ...rest, url })
    }
  }
  return <div className="dt-direct-client" data-index={index}>
    <div className="dt-subhead">
      <span className="dt-section-title">{t('remoteClientNumber', { number: index + 1 })}</span>
      <span className="dt-row-meta">
        {status && <Tag tone={status.state === 'online' ? 'success' : status.state === 'conflict' ? 'danger' : 'warning'}>
          {t(`remoteClientState.${status.state}`)}{status.nodeId ? ` · ${status.nodeId}` : ''}
        </Tag>}
        <Button size="sm" variant="ghost" disabled={disabled} aria-label={t('remoteClientRemove', { number: index + 1 })}
          onClick={onRemove} icon={<Icon name="trash" size={14} />} />
      </span>
    </div>
    <div className="dt-grid2">
      <Field label={t('remoteClientEndpoint')} hint={t('remoteClientEndpointHint')}>
        <Input className="dt-mono" value={client.url} placeholder="ws://127.0.0.1:19840/ws/nodes" spellCheck={false}
          disabled={disabled} onChange={event => setUrl(event.target.value)} />
      </Field>
      <Field label={t('remoteClientToken')} hint={t('remoteClientTokenHint')}>
        <Input className="dt-mono" type="password" value={client.token ?? ''} placeholder={saved?.hasToken ? t('remoteClientKeepToken') : 'optional-token'}
          spellCheck={false} autoComplete="new-password" disabled={disabled || client.clearToken} onChange={event => onChange({ ...client, token: event.target.value })} />
      </Field>
    </div>
    {saved?.hasToken && <label className="dt-direct-client-clear-token">
      <input type="checkbox" checked={client.clearToken === true} disabled={disabled} onChange={event => onChange({
        ...client, clearToken: event.target.checked, token: event.target.checked ? undefined : client.token,
      })} />{t('remoteClientClearToken')}
    </label>}
    <div className="dt-row-meta">
      <Switch checked={client.enabled} disabled={disabled} label={t('remoteClientEnableRow', { number: index + 1 })} onChange={enabled => onChange({ ...client, enabled })} />
      <span>{client.enabled ? t('remoteClientEnabledRow') : t('remoteClientDisabled')}</span>
    </div>
    {error && <p className="dt-error" role="alert">{error}</p>}
  </div>
}

/** Editable list of direct AgentHost connections. A row's live state is shown only while its URL is unchanged. */
export function DirectClients({ clients, saved, savedEnabled, disabled, onChange }: {
  clients: DirectClientDraft[]
  saved: readonly SavedDirectClient[]
  savedEnabled: boolean
  disabled: boolean
  onChange: (clients: DirectClientDraft[]) => void
}) {
  const { t, call } = usePanel()
  const savedKey = JSON.stringify(saved.map(client => [client.url, client.enabled]))
  const pollEnabled = savedEnabled && saved.some(client => client.enabled)
  const { data, error: statusesError, reload } = usePoll(async () => ({
    savedKey, statuses: pollEnabled ? await call('GET execution/direct-clients') : [],
  }), [pollEnabled, savedKey])
  const statuses = useMemo(() => new Map(data?.savedKey === savedKey && pollEnabled && !statusesError
    ? data.statuses.map(status => [status.index, status]) : []), [data, savedKey, pollEnabled, statusesError])
  const update = (index: number, client: DirectClientDraft) => onChange(clients.map((item, itemIndex) => itemIndex === index ? client : item))
  const add = () => onChange([...clients, { url: '', enabled: true }])
  return <div className="dt-direct-clients">
    <div className="dt-subhead">
      <span className="dt-section-title">{t('remoteClientListTitle')}</span>
      <span className="dt-subhead-actions">
        {pollEnabled && <Button size="sm" variant="outline" onClick={() => { void reload() }}>{t('remoteClientRefresh')}</Button>}
        <Button size="sm" variant="outline" disabled={disabled} onClick={add} icon={<Icon name="plus" size={14} />}>{t('remoteClientAdd')}</Button>
      </span>
    </div>
    <Hint>{t('remoteClientListHint')}</Hint>
    {statusesError && <p className="dt-error" role="alert">{statusesError.message}</p>}
    {clients.length === 0 && <Hint>{t('remoteClientEmpty')}</Hint>}
    {clientRows(t, clients, saved).map(({ client, previous, savedIndex, error }, index) =>
      <DirectClientRow key={index} client={client} index={index} saved={previous}
        status={previous?.enabled ? statuses.get(savedIndex) : undefined} disabled={disabled} error={error}
        onChange={next => update(index, next)} onRemove={() => onChange(clients.filter((_, itemIndex) => itemIndex !== index))} />
    )}
    {!savedEnabled && clients.length > 0 && <Hint>{t('remoteClientDisabledHint')}</Hint>}
  </div>
}
