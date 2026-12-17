import { useEffect, useRef, useState } from 'react'
import type { ApiRequest, ApiResponse } from '../../app/api.ts'
import { ApiError } from '../api.ts'
import { Button, Input, Modal, Switch } from '../controls.tsx'
import { DispatchRecord } from '../dispatch-record.tsx'
import { usePanel } from '../provider.tsx'
import { Field, useSettings } from '../settings-kit.tsx'

type Sample = ApiRequest<'POST execution/dispatch-preview'>['body']

export function DispatchPreview({ disabled }: { disabled: boolean }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  return <>
    <Button size="sm" variant="outline" disabled={disabled} onClick={() => setOpen(true)}>{t('dispatchPreview')}</Button>
    {open && <PreviewDialog close={() => setOpen(false)} />}
  </>
}

function PreviewDialog({ close }: { close: () => void }) {
  const { t, call } = usePanel()
  const { sources, blocks } = useSettings().settings
  const options = [...new Set([...sources.map(source => source.id), ...blocks.executor.value.routing.rules.flatMap(rule => rule.match.sources ?? [])])]
  const [sample, setSample] = useState<Sample>({ request: '', strength: 'explicit', requireImages: false,
    source: sources.find(source => source.value.enabled)?.id ?? options[0] ?? '' })
  const [route, setRoute] = useState<ApiResponse<'POST execution/dispatch-preview'>>()
  const [error, setError] = useState<'dispatchFailed' | 'dispatchBusy'>()
  const [busy, setBusy] = useState(false)
  const running = useRef<AbortController | null>(null)
  useEffect(() => () => running.current?.abort(), [])
  const edit = (change: Partial<Sample>) => {
    setSample({ ...sample, ...change })
    setError(undefined)
    setRoute(undefined)
  }
  const run = async () => {
    if (running.current) return
    const controller = running.current = new AbortController()
    setBusy(true)
    setError(undefined)
    setRoute(undefined)
    try {
      const result = await call('POST execution/dispatch-preview', { body: sample, signal: controller.signal })
      if (!controller.signal.aborted) setRoute(result)
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof ApiError && failure.status === 429 ? 'dispatchBusy' : 'dispatchFailed')
    } finally {
      running.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  return <Modal open onClose={close} title={t('dispatchPreview')} closeLabel={t('close')} className="dt-dispatch-modal"
    description={t('dispatchPreviewHint')} footer={<>
      <Button onClick={close}>{t(busy ? 'cancel' : 'close')}</Button>
      <Button variant="primary" disabled={busy || !sample.request.trim() || !sample.source.trim()} onClick={run}>
        {t(busy ? 'dispatchRunning' : 'dispatchRun')}
      </Button>
    </>}>
    <div className="dt-form">
      <Field label={t('dispatchRequest')}><textarea className="dt-textarea" rows={3} disabled={busy} maxLength={6000}
        value={sample.request} onChange={event => edit({ request: event.target.value })} /></Field>
      <div className="dt-dispatch-conditions">
        <Field label={t('dispatchSource')}><Input list="dispatch-sources" disabled={busy} maxLength={120} value={sample.source}
          onChange={event => edit({ source: event.target.value })} /></Field>
        <datalist id="dispatch-sources">{options.map(id => <option key={id} value={id} />)}</datalist>
        <Field label={t('executionRoutingStrength')}><select className="dt-select" disabled={busy} value={sample.strength}
          onChange={event => edit({ strength: event.target.value as Sample['strength'] })}>
          <option value="explicit">{t('executionRoutingExplicit')}</option><option value="inferred">{t('executionRoutingInferred')}</option>
        </select></Field>
      </div>
      <div className="dt-switch-row">{t('dispatchImages')}<Switch checked={sample.requireImages} disabled={busy}
        label={t('dispatchImages')} onChange={requireImages => edit({ requireImages })} /></div>
      {error && <p role="alert" className="dt-banner">{t(error)}</p>}
      {route && <div role="status"><DispatchRecord route={route} preview /></div>}
    </div>
  </Modal>
}
