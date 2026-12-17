import { useState } from 'react'
import type { ApiResponse } from '../../app/api.ts'
import { Button } from '../controls.tsx'
import { useAction, usePanel } from '../provider.tsx'
import { ConfirmButton, Hint, Section } from '../widgets.tsx'

/** Refresh only on demand. Changing the report remounts the entire review, including the approval dialog. */
export function RemoteReview({ id, version, title, reload }: { id: string; version: string; title: string; reload: () => Promise<void> }) {
  const { call, t } = usePanel()
  const [snapshot, setSnapshot] = useState<ApiResponse<'GET tickets/:id/review/:version'>>()
  const read = useAction(async () => {
    setSnapshot(undefined)
    const evidence = await call('GET tickets/:id/review/:version', { id, version })
    if (evidence.ticketId === id && evidence.reportVersion === version) setSnapshot(evidence)
  })
  const approve = async () => {
    if (!snapshot?.fingerprint || snapshot.problems.length) return
    try {
      await call('POST tickets/:id/review', { id, body: { decision: 'approve', reportVersion: version, fingerprint: snapshot.fingerprint } })
    } finally { setSnapshot(undefined); await reload() }
  }
  const pull = snapshot?.pull
  return <Section title={t('reviewEvidence')} icon="review">
    <Hint>{t('reviewEvidenceHint')}</Hint>
    <Button variant="outline" size="sm" onClick={() => void read.run()} disabled={read.busy}>{t('reviewEvidenceRefresh')}</Button>
    {snapshot && <>
      {snapshot.problems.map(problem => <p key={problem} className="dt-error">{problem}</p>)}
      {snapshot.warnings.map(warning => <p key={warning} className="dt-banner">{warning}</p>)}
      {snapshot.artifacts.length > 0 && <ul className="dt-plain-list">
        {snapshot.artifacts.map(item => <li key={item.artifactId}>{item.fileName} · {item.size} B · SHA-256 {item.sha256.slice(0, 12)}</li>)}
      </ul>}
      {pull && <>
        <p className="dt-mono">{snapshot.repository?.repository} #{pull.number} · {pull.state}</p>
        <p className="dt-mono">{pull.base} → {pull.head}</p>
        <ul className="dt-plain-list">
          {pull.checks.checks.map((item, i) => <li key={i}>{item.name} · {item.conclusion ?? item.status}</li>)}
          {pull.checks.statuses.map((item, i) => <li key={`s-${i}`}>{item.context} · {item.state}</li>)}
        </ul>
        <pre className="dt-review-diff">{pull.diff}</pre>
      </>}
      {!snapshot.problems.length && (pull || snapshot.artifacts.length > 0) && <ConfirmButton key={snapshot.fingerprint} variant="outline" icon="review" label={t('reviewApprove')}
        title={t('reviewApproveTitle')} message={t('reviewApproveConfirm', { title: pull ? `${title} · #${pull.number} · ${pull.head.slice(0, 12)}` : title })}
        onConfirm={approve} />}
    </>}
  </Section>
}
