/** Ticket detail page: stage and actions, Mandate details, undelivered/delivered Inputs, subscribed Threads, and Assignments. */
import { useEffect, useState, type ReactNode } from 'react'
import { cliTitle } from '@superagent-studio/agent-host/providers/shared/cli-presentation'
import { ApiError, usePoll, type TicketPageView } from './api.ts'
import { Button, DisclosureRow, Dot, Icon, Input, Tag, type IconName } from './controls.tsx'
import { decisionMark, reportDot, ticketMark } from './marks.ts'
import { useAction, usePanel } from './provider.tsx'
import { settingsRoute } from './route.ts'
import { DispatchRecord } from './dispatch-record.tsx'
import { Earlier, ThreadLine, automatedRuns } from './rows.tsx'
import { CliIcon } from './settings/cli-workers.tsx'
import { actorName, localized, readableMarkers, reasonLabel, threadSource, valueLabel, when } from './text.ts'
import { ReportArtifacts } from './ticket/artifacts.tsx'
import { TicketQuestions } from './ticket/questions.tsx'
import { RemoteReview, ReviewHistory } from './ticket/review.tsx'
import { ActionLink, ConfirmButton, ExternalLink, Hint, KeyValues, LabelValue, LoadState, MarkdownLite, PageHead, Section, SessionButton,
  StageMark, When } from './widgets.tsx'

type Input = TicketPageView['inputs'][number]
function InputEvidence({ input }: { input: Input }) {
  const { t } = usePanel()
  if (!input.delivered) return <Tag tone="warning">{t('inputQueued')}</Tag>
  if (input.kind !== 'trigger') return null
  const delivered = !!(input.deliveredTo || input.deliveredAt || input.readAt)
  return <>
    {delivered ? <span>{t('inputDelivered')} {input.deliveredAt && <When at={input.deliveredAt} />}</span>
      : <span>{t('inputNoEvidence')}</span>}
    {input.readAt ? <span><Tag tone="success" title={input.readTurnId}>{t('inputRead')}</Tag> <When at={input.readAt} /></span>
      : delivered && <span>{t(input.readAt === null && !input.resolvedAt ? 'inputUnread' : 'inputNoReadEvidence')}</span>}
    {input.disposition && !(input.resolvedAt && input.disposition === 'pending') && <span>
      <Tag tone={input.disposition === 'accepted' ? 'info' : 'neutral'}>{t(`inputDisposition.${input.disposition}`)}</Tag>
      {input.dispositionAt && <> <When at={input.dispositionAt} /></>}
    </span>}
    {input.resolvedAt && (!input.disposition || input.disposition === 'pending') && <span>{t('inputArchived')} <When at={input.resolvedAt} /></span>}
  </>
}

function PendingInputHint({ ticket, missingRequired }: { ticket: TicketPageView; missingRequired: boolean }) {
  const { t } = usePanel()
  if (ticket.authorizationHold) return t(ticket.authorizationHold === 'revoked' ? 'inputRevoked' : 'inputPendingAuth')
  if (ticket.ended || ticket.assignments.at(-1)?.state === 'ended') return t('inputStopped')
  if (ticket.paused) return t('inputPausedHint')
  if (missingRequired) return t('inputAttachmentRetry')
  if (ticket.capacityWait) return null
  if (ticket.deliveryWait) return t('inputNodeWait', { node: ticket.executionRoute?.nodeName || ticket.deliveryWait.nodeId,
    since: when(ticket.deliveryWait.since, t('lang')) })
  if (ticket.deliveryError) return t('inputRetryHint')
  if (ticket.actions.retry) return t('inputBlocked')
  return t((ticket.executionRoute ?? ticket.executor).kind === 'hosted-agent' ? 'inputNextTurn' : 'inputWaitingHint')
}

function InputLine({ input, earlier = [] }: { input: Input; earlier?: { id: string; at: string; preview: string }[] }) {
  const { t, navigate } = usePanel()
  const trigger = input.kind === 'trigger' ? input.trigger : undefined
  return <li className="dt-row">
    <Dot state={input.delivered ? 'idle' : 'warning'} label={valueLabel(t, 'input', input.kind)} />
    <div className="dt-row-main">
      {trigger ? <div className="dt-row-title"><button type="button" className="dt-open" onClick={() => navigate({ page: 'trigger',
        id: trigger.thread, query: { trigger: trigger.id } })}>
        {actorName(t, trigger.actor)}{t('labelSeparator')}{readableMarkers(t, trigger.preview) || t('empty')}
      </button></div> : <div className="dt-row-title">{valueLabel(t, 'input', input.kind)}</div>}
      <div className="dt-row-meta">{input.kind === 'trigger' && <span>{valueLabel(t, 'input', input.kind)}</span>}
        <span>{t('inputReceived')} <When at={input.at} /></span><InputEvidence input={input} /></div>
      {(input.kind === 'text' || input.kind === 'note') && input.text && <div className="dt-row-quote"><MarkdownLite text={input.text} /></div>}
      {trigger?.handback && <Hint>{t('inputHandedBack', { reason: trigger.handback.reason })}</Hint>}
      <Earlier items={earlier} />
    </div>
  </li>
}
function InputList({ inputs }: { inputs: Input[] }) {
  const sender = (input: Input) => input.kind === 'trigger' && input.trigger && !input.trigger.human
    ? `${input.trigger.actor.source}:${input.trigger.actor.id}` : undefined
  const shown = (input: Input) => ({ id: input.id, at: input.at, preview: input.kind === 'trigger' ? input.trigger?.preview ?? '' : '' })
  return <ul className="dt-list">{automatedRuns(inputs, sender).map(run => <InputLine key={run.item.id} input={run.item}
    earlier={run.earlier.map(shown)} />)}</ul>
}

function Details({ icon, title, open = false, children }: { icon: IconName; title: ReactNode; open?: boolean; children: ReactNode }) {
  const [shown, setShown] = useState(open)
  // Keep the user's place when a read receipt arrives during polling.
  useEffect(() => { if (open) setShown(true) }, [open])
  return <DisclosureRow icon={<Icon name={icon} />} title={title} open={shown} onToggle={() => setShown(!shown)}>
    <div className="dt-disclosure-body">{children}</div>
  </DisclosureRow>
}

function AgentStage({ ticket }: { ticket: TicketPageView }) {
  const { t } = usePanel()
  if (ticket.capacityWait) return <StageMark state="warning" icon="clock"
    label={t(ticket.capacityWait.previousTurn ? 'executionTurnWait' : 'executionCapacityWait')} />
  if (ticket.deliveryWait && (ticket.stage === 'working' || ticket.stage === 'idle')) {
    return <StageMark state="warning" icon="clock" label={t('executionRouteWaiting')} />
  }
  if (ticket.stage === 'working' && ticket.review?.state === 'pending' && !ticket.reportNeedsUpdate) {
    return <StageMark state="warning" icon="review" label={t('stage.review')} />
  }
  const status = ticketMark(t, ticket)
  return <StageMark state={status.dot} icon={status.icon} label={status.label} />
}

/** A route describes this Ticket's first dispatch. Current settings cannot fill in missing historical facts. */
function TicketAgent({ ticket, actor }: { ticket: TicketPageView; actor: string }) {
  const { t } = usePanel()
  const { executionRoute: route, executor } = ticket
  // Before an external run exists, the workspace projection still reports its built-in default.
  const embedded = (route ?? executor).kind === 'embedded-dsh'
  const unassigned = !route && embedded && !ticket.assignments.some(assignment => assignment.startedAt)
  const provider = route?.providerId ?? (executor.kind === 'hosted-agent' ? executor.providerId : undefined)
  const missing = t('executionRouteMissing')
  const agent = embedded ? t('driverDsh') : provider ? cliTitle(provider) : missing
  const name = unassigned ? (ticket.ended ? missing : t('executionRouteUnassigned')) : agent
  const local = embedded || (route?.nodeId ? route.nodeId === 'self' : executor.placement === 'local')
  const node = local ? t('executionRoutingLocal') : route?.nodeName || t('placementRemote')
  const model = route?.model || (route?.connection ? t(embedded ? 'executionRouteDshDefault' : 'executionRouteInherit') : missing)
  const rows: [string, ReactNode][] = [[t('workspaceNode'), node],
    [t('executionRouteMethod'), route ? t(`executionRouteSelectedBy.${route.selectedBy}`) : missing]]
  if (route?.selectedBy === 'policy') rows.push([t('executionRouteStrategy'), route.strategyInstruction || missing])
  if (route?.selectedBy === 'rule') {
    const match = route.ruleMatch
    const sources = match?.sources?.map(source => valueLabel(t, 'source', source)).join(t('executionRouteOr'))
    const strength = match?.mandateStrength && t(match.mandateStrength === 'explicit' ? 'executionRoutingExplicit' : 'executionRoutingInferred')
    rows.push([t('executionRouteRule'), [sources, strength].filter(Boolean).join(' · ') || missing])
  }
  if (route?.fallbackReason) rows.push([t('executionRouteFallback'), t(`executionRouteFallback.${route.fallbackReason}`)])
  rows.push([t('executionRouteModel'), model])
  const details: [string, ReactNode][] = []
  if (route?.connection) details.push([t('executionRouteConnection'), valueLabel(t, 'executionConnection', route.connection)])
  if (route) details.push([t('executionRouteTarget'), route.targetId])
  if (route?.nodeId && !local) details.push([t('executionRouteNode'), route.nodeId])
  if (route?.selectedBy === 'rule' && route.ruleId) details.push([t('executionRouteRuleId'), route.ruleId])
  if (route) details.push([t('executionRouteVersion'), route.policyVersion])
  return <section className="dt-card dt-ticket-agent" aria-label={t('executionRouteAgent')}>
    <div className="dt-row-meta dt-status-line">
      <h3 className="dt-row-title">{!embedded && provider ? <CliIcon id={provider} /> : <Icon name={unassigned ? 'queue' : 'session'} />}{name}</h3>
      <AgentStage ticket={ticket} />
      {ticket.paused && !ticket.ended && <Tag tone="warning">{t('processingPaused')}</Tag>}
      <LabelValue label={t('ticketMandateLabel')} value={valueLabel(t, 'strength', ticket.mandate.strength)} />
      <LabelValue label={t('ticketActorLabel')} value={`${valueLabel(t, 'source', ticket.mandate.actor.source)} · ${actor}`} />
      <LabelValue label={t('ticketUpdatedLabel')} value={when(ticket.updatedAt, t('lang'))} />
    </div>
    {ticket.capacityWait && !ticket.paused && <Hint>{t(ticket.capacityWait.previousTurn ? 'inputTurnWait' : 'inputCapacityWait', {
      node: route?.nodeName || ticket.capacityWait.nodeId || node,
      since: when(ticket.capacityWait.since, t('lang')) })}</Hint>}
    {!unassigned && <KeyValues rows={rows} />}
    {route?.trace && <Details icon="history" title={t('dispatchRecord')}><DispatchRecord route={route} /></Details>}
    {!!details.length && <Details icon="settings" title={t('executionRouteDetails')}><KeyValues rows={details} /></Details>}
  </section>
}

function Assignments({ ticket }: { ticket: TicketPageView }) {
  const { t } = usePanel()
  const report = (state: string) => t('assignmentReportShort', { state: valueLabel(t, 'report', state) })
  return <ul className="dt-list">{ticket.assignments.slice().reverse().map((item, index) => <li key={item.id} className="dt-row">
    <Dot state={item.state === 'running' ? reportDot(item.report?.state) : 'idle'} label={valueLabel(t, 'assignment', item.state)} />
    <div className="dt-row-main">
      <div className="dt-row-title">{t('assignmentNumber', { number: ticket.assignments.length - index })}</div>
      <div className="dt-row-meta">
        {/* A running Assignment whose worker reported a non-progress state has ended its turn; show that report as its tag and end its span there. */}
        {item.turnEndedAt && item.report ? <Tag tone="neutral">{report(item.report.state)}</Tag> : <Tag tone={item.state === 'running'
          ? 'info'
          : 'neutral'}>{valueLabel(t, 'assignment', item.state)}</Tag>}
        {item.state !== 'running' && item.report && <span>{report(item.report.state)}</span>}
        <span>{t('assignmentSpan', { from: when(item.startedAt ?? item.createdAt, t('lang')), to: when(item.endedAt ?? item.turnEndedAt,
          t('lang')) || t('now') })}</span>
        {item.endedReason && <span>{reasonLabel(t, item.endedReason)}</span>}
      </div>
    </div>
    {item.ref && item.ref !== ticket.sessionId && <div className="dt-row-actions"><SessionButton variant="outline"
      sessionId={item.ref} /></div>}
  </li>)}</ul>
}

/** A checklist describes the Worker’s claim. A ready version must keep its own evidence during review. */
function RequirementChecks({ ticket }: { ticket: TicketPageView }) {
  const { t, navigate } = usePanel()
  const assignment = ticket.assignments.at(-1), report = assignment?.report
  const ready = report?.state === 'ready' && report.version === ticket.reportVersion
  const frozen = ready && report.coverage?.length ? { version: report.version, assignmentId: report.assignmentId,
    at: report.at, items: report.coverage } : report?.state === 'waiting' && ticket.heldCoverage?.version === assignment?.heldReportVersion
      ? ticket.heldCoverage : undefined
  const items = frozen?.items ?? ticket.coverage?.items
  if (!items?.length) return null
  const owner = frozen ? frozen.assignmentId ?? assignment?.id : ticket.coverage?.assignmentId
  const index = ticket.assignments.findIndex(item => item.id === owner)
  const blocked = items.filter(item => item.status === 'blocked').length
  const open = blocked + items.filter(item => item.status === 'pending').length
  const withdrawn = items.filter(item => item.status === 'withdrawn').length
  const done = items.filter(item => item.status === 'done').length
  const rejected = ticket.review?.state === 'rejected' && ticket.review.reportVersion === frozen?.version
  return <Section title={t('coverageTitle')} count={t('coverageTotal', { done, total: items.length })} icon="review">
    <Hint>{t('coverageHint')}</Hint>
    <div className="dt-row-meta">
      {index >= 0 && <span>{t('assignmentNumber', { number: index + 1 })}</span>}
      {frozen?.version && <span>{t('coverageSnapshot', { version: frozen.version })}</span>}
      <When at={frozen?.at ?? ticket.coverage?.updatedAt} />
      {!!open && <Tag tone={blocked ? 'warning' : 'info'}>{t('coverageOpen', { open, blocked })}</Tag>}
      {!!withdrawn && <Tag tone="neutral">{t('coverageWithdrawn', { count: withdrawn })}</Tag>}
    </div>
    {owner !== assignment?.id && <p className="dt-banner">{t('coverageEarlier')}</p>}
    {!frozen && (ready || assignment?.heldReportVersion) && <Hint>{t('coverageUnbound')}</Hint>}
    {ticket.reportNeedsUpdate ? <p className="dt-banner">{t(ticket.reportNeedsUpdate === 'pending' ? 'coverageHeld' : 'coverageExpired')}</p>
      : frozen && rejected && <p className="dt-banner">{t('coverageRejected')}</p>}
    <ul className="dt-list">{items.map(item => {
      const input = item.withdrawalTriggerId && ticket.inputs.find(candidate => candidate.kind === 'trigger'
        && candidate.trigger?.id === item.withdrawalTriggerId)
      const source = input && input.kind === 'trigger' ? input.trigger : undefined
      return <li key={item.key} className="dt-row">
        <Tag tone={item.status === 'blocked' ? 'warning' : item.status === 'pending' ? 'info' : 'neutral'}>{t(`coverage.${item.status}`)}</Tag>
        <div className="dt-row-main">
          <div className="dt-event-text">{item.requirement}</div>
          {item.criterion !== undefined && <Hint>{t('coverageCriterion', { number: item.criterion })}</Hint>}
          {item.evidence && <div className="dt-event-text">{t('coverageEvidence')}{t('labelSeparator')}{item.evidence}</div>}
          {item.status === 'withdrawn' && item.withdrawalTriggerId && <div className="dt-row-meta">
            <span>{t('coverageSource')}</span>
            {source ? <button type="button" className="dt-textlink" onClick={() => navigate({ page: 'trigger', id: source.thread,
              query: { trigger: source.id } })}>{readableMarkers(t, source.preview) || source.id}</button> : <span>{item.withdrawalTriggerId}</span>}
          </div>}
        </div>
      </li>
    })}</ul>
  </Section>
}

function MandateDetails({ ticket, actor }: { ticket: TicketPageView; actor: string }) {
  const { t, navigate } = usePanel()
  const { mandate, decision } = ticket
  const fact = (item: TicketPageView['basis']['facts'][number]): string => {
    if (item.name === 'legacyAuthority') return valueLabel(t, 'legacy', item.value)
    if (item.name === 'mode' || item.name === 'addressed') return valueLabel(t, item.name, item.value)
    if (item.name === 'admission') return valueLabel(t, 'admissionCell', item.value)
    if (item.name === 'rules') return item.value.map(rule => rule.name).join(t('listSeparator'))
    return item.name === 'sender' ? item.value : t('yes')
  }
  const { legacy } = ticket.basis
  // Omit `sender` when it matches `actor`, which is already shown on the status line.
  const facts = ticket.basis.facts.filter(item => !(item.name === 'sender' && item.value === actor))
  const direction = decision?.direction
  const rows: [string, ReactNode][] = decision ? [
    [t('term.trigger'), <button type="button" className="dt-trigger-link" onClick={() => navigate({ page: 'trigger', id: decision.thread,
      query: { trigger: decision.triggerIds[0] ?? '' } })}>
      <span className="dt-trigger-text">{readableMarkers(t, decision.preview) || t('empty')}</span>
      <span className="dt-row-meta"><span>{valueLabel(t, 'source', mandate.actor.source)} · {actor}</span><When at={decision.at} /></span>
    </button>],
    [t('term.decision'), <div className="dt-kv-stack">
      <span>{decisionMark(t, decision.outcome).label}</span>
      <Hint>{reasonLabel(t, decision.reason)}</Hint>
      {decision.rules.map(rule => <Hint key={rule.id}>{t(rule.matched ? 'ruleMatched' : 'ruleUnmatched', { rule: rule.name,
        reason: rule.reason })}</Hint>)}
      {direction && <Hint>{t('directionLine', { intent: t(direction.implementation_requested ? 'intentYes' : 'intentNo'),
        basis: valueLabel(t, 'targetBasis', direction.target_basis),
        design: t(direction.requires_design_decision ? 'designNeeded' : 'designNotNeeded') })} {t('directionEvidence',
          { evidence: direction.evidence })}</Hint>}
    </div>],
  ] : []
  const version = <button type="button" className="dt-textlink dt-mono" onClick={() => navigate(settingsRoute('eval',
    { version: mandate.policyVersion }))}>{mandate.policyVersion.slice(0, 8)}</button>
  return <Section title={t('mandateDetails')} icon="shield">
    <KeyValues rows={[...rows, [t('term.scope'), legacy ? t('legacyScopeShort') : mandate.scope || t('empty')],
      ...facts.map((item): [string, string] => [valueLabel(t, 'basis', item.name), fact(item)]),
      ...legacy ? [] : [[t('policyVersion'), version] as [string, ReactNode]]]} />
  </Section>
}

export function TicketPage({ id }: { id: string }) {
  const { t, call, navigate } = usePanel()
  const { data, error, reload } = usePoll(signal => call('GET tickets/:id', { id, signal }), [id])
  const [rejection, setRejection] = useState<{ version?: string; note: string }>({ note: '' })
  const rejectNote = rejection.version === data?.reportVersion ? rejection.note : ''
  const after = async (request: Promise<unknown>) => { await request; await reload() }
  const reject = useAction(async () => {
    await after(call('POST tickets/:id/review', { id, body: { decision: 'reject', note: rejectNote.trim(), reportVersion: data?.reportVersion } }))
    setRejection({ note: '' })
  })
  if (!data) return <><PageHead
    title={t('term.ticket')} />{error instanceof ApiError && error.missing ? <Hint>{t('ticketNotFound')}</Hint> : <LoadState
      error={error} loading />}</>
  const hosted = (data.executionRoute ?? data.executor).kind === 'hosted-agent'
  const actor = actorName(t, data.mandate.actor)
  const { legacy } = data.basis
  const undelivered = data.inputs.filter(input => !input.delivered)
  const history = data.inputs.filter(input => input.delivered)
  const unconfirmed = history.some(input => input.kind === 'trigger' && input.readAt === null && !input.resolvedAt && !!input.deliveredTo)
  const attachments = data.inboundAttachments ?? []
  const missingRequired = attachments.some(item => item.required && item.status === 'missing')
  const failedText = /^(?:\w+Error|Error)\b[:：]/.test(data.summary)
  const failed = data.stage === 'person' && data.action === 'failed'
  const opening = data.threads.find(thread => thread.url)
  const ended = data.ended && (() => {
    const outcome = valueLabel(t, 'outcome', data.ended.outcome), reason = reasonLabel(t, data.ended.reason), time = when(data.ended.at,
      t('lang'))
    return reason ? t('endedAt', { time, outcome, reason }) : t('endedAtShort', { time, outcome })
  })()
  return <>
    <PageHead title={data.title}>
      {opening?.url && <ActionLink href={opening.url}>{t('openThread', { source: valueLabel(t, 'source', threadSource(opening.source, opening.key)) })}</ActionLink>}
      {data.actions.retry && <ConfirmButton variant="outline" icon="refresh" label={t('retry')} title={t('retryTitle')}
        message={t('retryConfirm', { title: data.title })}
        onConfirm={() => after(call('POST tickets/:id/retry', { id }))} />}
      {data.actions.review && !data.reviewEvidenceRequired && <ConfirmButton key={data.reportVersion} variant="outline" icon="review" label={t('reviewApprove')} title={t('reviewApproveTitle')}
        message={t('reviewApproveConfirm', { title: data.title })}
        onConfirm={() => after(call('POST tickets/:id/review', { id, body: { decision: 'approve', reportVersion: data.reportVersion } }))} />}
      {!hosted && data.sessionId && (
        <SessionButton variant="outline" sessionId={data.sessionId} label={t('openBuiltinSession')} />
      )}
      {data.directory && (
        <Button variant="outline" size="sm" icon={<Icon name={hosted ? 'session' : 'queue'} size={14} />}
          onClick={() => navigate({ page: 'workspaces', id: data.id })}>
          {t(hosted ? 'openWorkspace' : 'openWorkspaceSession')}
        </Button>
      )}
    </PageHead>
    {error && <LoadState error={error} loading={false} />}
    <TicketAgent key={data.id} ticket={data} actor={actor} />
    {ended && <Hint>{ended}</Hint>}
    {data.diagnosis && <Section title={t('diagnosticEnabled')}>
      <strong>{t(`diagnosis.${data.diagnosis.category}`)}</strong>
      <p>{data.diagnosis.issue ? t(`diagnosisIssue.${data.diagnosis.issue}`) : data.diagnosis.reason}</p>
      {data.diagnosis.suggestion && <p>{t('diagnosticSuggestion', { text: data.diagnosis.suggestion })}</p>}
      {!!data.diagnosis.evidence.length && <Hint>{t('diagnosticEvidence', { ids: data.diagnosis.evidence.join(', ') })}</Hint>}
      <div className="dt-row-meta">
        <span>{t('watchdogLastChecked', { at: new Date(data.diagnosis.at).toLocaleString() })}</span>
        <span>{t('diagnosticNext', { at: new Date(data.diagnosis.nextCheckAt).toLocaleString() })}</span>
        {data.diagnosis.model && <span>{data.diagnosis.model}</span>}
        {data.diagnosis.usage && <span>{t('diagnosticUsage', { input: data.diagnosis.usage.inputTokens, output: data.diagnosis.usage.outputTokens })}</span>}
      </div>
    </Section>}
    {data.reportNeedsUpdate && <p className="dt-banner">{t(`reportNeedsUpdate.${data.reportNeedsUpdate}`)}</p>}
    <TicketQuestions ticket={data} />
    {data.reviewEvidenceRequired && !data.reportVersion && <p className="dt-banner">{t('reviewLegacyEvidence')}</p>}
    {data.actions.review && data.reviewEvidenceRequired && data.reportVersion && <RemoteReview key={`${data.id}:${data.reportVersion}`}
      id={data.id} title={data.title} version={data.reportVersion} reload={reload} />}
    {data.reportDelivery && data.reportDelivery.version === data.reportVersion && <ReportArtifacts key={`${data.id}:${data.reportVersion}`}
      ticket={data.id} report={data.reportDelivery} items={data.artifacts ?? []} deliveries={data.artifactDeliveries ?? []} reload={reload} />}
    {/* Ordinary progress stays in the Session/Channels; only a report that halted work (blocked/failed) is shown here. */}
    {data.actions.retry && data.summary && <p className={`dt-banner${failed ? ' dt-danger' : ''}${failedText ? ' dt-mono' : ''}`}>
      <span className="dt-banner-label">{t(failed ? 'failedPrefix' : 'blockedPrefix')}</span>{data.summary}
    </p>}
    {data.deliveryError && <p className="dt-banner dt-danger dt-mono">
      <span className="dt-banner-label">{t('deliveryFailedPrefix')}</span>{data.deliveryError}
    </p>}
    {(data.review?.state === 'pending' || data.reviewEvidenceRequired || data.manualReviewOnly) && !data.reportNeedsUpdate && <div className="dt-banner">
      <span className="dt-banner-label">{t(data.manualReviewOnly ? 'reviewManualPending' : 'reviewPendingLabel')}</span>
      {data.review?.note ?? data.summary}
      {data.actions.review && !data.ended && <form className="dt-banner-actions" onSubmit={event => {
        event.preventDefault()
        if (!rejectNote.trim()) return
        void reject.run()
      }}>
        <Input value={rejectNote} placeholder={t('reviewRejectPlaceholder')}
          onChange={event => setRejection({ version: data.reportVersion, note: event.target.value })} />
        <Button type="submit" variant="outline" disabled={reject.busy || !rejectNote.trim()}>{t('reviewReject')}</Button>
      </form>}
    </div>}
    <ReviewHistory ticket={data} />
    {data.acceptanceCriteria && data.acceptanceCriteria.length > 0 && <Section title={t('acceptanceCriteriaLabel')} icon="review">
      <ul className="dt-list">{data.acceptanceCriteria.map((criterion, index) => <li key={index} className="dt-row">{criterion}</li>)}</ul>
    </Section>}
    {attachments.length > 0 && <Section title={t('inputAttachments')} count={attachments.length} icon="inbox">
      <ul className="dt-list">{attachments.map((item, index) => {
        const staged = item.status === 'staged'
        const state = t(staged ? 'inputAttachmentStaged' : 'inputAttachmentMissing')
        return <li className="dt-row" key={index}>
          <Dot state={staged ? 'done' : item.required ? 'error' : 'warning'} label={state} />
          <div className="dt-row-main">
            <div className="dt-row-title">{item.name}</div>
            <div className="dt-row-meta">
              <span>{t(item.required ? 'inputAttachmentRequired' : 'inputAttachmentOptional')}</span>
              <span>{state}</span>
              <span>{t('inputAttachmentAttempts', { count: item.attempts })}</span>
              {item.reason && <span>{item.reason}</span>}
            </div>
          </div>
        </li>
      })}</ul>
    </Section>}
    <RequirementChecks ticket={data} />
    <MandateDetails ticket={data} actor={actor} />
    {undelivered.length > 0 && <Section title={t('undeliveredInputs')} count={undelivered.length}>
      {(!data.capacityWait || data.paused) && <Hint><PendingInputHint ticket={data} missingRequired={missingRequired} /></Hint>}
      <InputList inputs={undelivered} />
    </Section>}
    {data.threads.length > 0 && <Section title={t('subscribedThreads')} count={data.threads.length}>
      <ul className="dt-list">{data.threads.map(thread => <ThreadLine key={thread.key} thread={thread} ticketId={data.id}
        context={thread.context} />)}</ul>
    </Section>}
    <div className="dt-details">
      {/* A single Assignment adds nothing beyond the status line; list Assignments only once work has been resumed or handed over. */}
      {data.assignments.length > 1 && <Details icon="queue" title={`${t('term.assignment')} · ${data.assignments.length}`} open><Assignments
        ticket={data} /></Details>}
      {data.environment.length > 0 && <Details icon="settings" title={t('term.environment')}>
        <table className="dt-table"><tbody>{data.environment.map(variable => <tr key={variable.key} title={localized(t,
          variable.description)}>
          <td className="dt-mono">{variable.key}</td><td className="dt-mono">{variable.value || <span
            className="dt-hint">{t('empty')}</span>}</td>
        </tr>)}</tbody></table>
      </Details>}
      <Details icon="message" title={t('term.channel')}>
        <ul className="dt-plain-list">{data.channels.map((item, index) => <li key={index}>
          <ExternalLink href={item.url} icon={item.source === 'github' ? 'pull' : 'message'}>{localized(t, item.label)}</ExternalLink>
        </li>)}</ul>
      </Details>
      {history.length > 0 && <Details key={data.id} icon="inbox" title={t('inputRecorded',
        { count: history.length })} open={unconfirmed}>
        <InputList inputs={history} />
      </Details>}
      <Details icon="hash" title={t('identifiers')}>
        <KeyValues rows={[[t('ticketId'), <span className="dt-mono">{data.id}</span>], [t('executionDirectory'), <span
          className="dt-mono">{data.directory ?? t('empty')}</span>],
          ...legacy && data.mandate.scope ? [[t('legacyAssignment'), <span
            className="dt-mono dt-clamp">{data.mandate.scope}</span>] as [string, ReactNode]] : []]} />
      </Details>
    </div>
    {data.actions.stop && <div className="dt-danger-zone">
      <span className="dt-hint">{t('stopHint')}</span>
      <ConfirmButton variant="outline" label={t('stop')} title={t('stopConfirmTitle')} message={t('stopConfirm', { title: data.title })}
        onConfirm={() => after(call('POST tickets/:id/stop', { id }))} />
    </div>}
  </>
}
