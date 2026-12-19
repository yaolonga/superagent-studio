/** The editor is opt-in. Opening it does not authorize a check. */
import type { CiTrialPolicy } from '../../app/ci-trial/policy.ts'
import { Button, Input, SegmentedControl, Switch } from '../controls.tsx'
import { usePanel } from '../provider.tsx'
import { Field } from '../settings-kit.tsx'
import { Hint, Section } from '../widgets.tsx'

export function CiTrialFields({ value, onChange }: {
  value?: CiTrialPolicy
  onChange: (next: CiTrialPolicy | undefined) => void
}) {
  const { t } = usePanel()
  if (!value) return <Section title={t('ciTrialTitle')} action={<Button size="sm" variant="outline" onClick={() => onChange({
    enabled: false, origin: { provider: 'github', repository: '' }, branch: '', check: '', argv: [], timeoutSeconds: 120,
    docker: { mirror: '', image: '' },
  })}>{t('ciTrialConfigure')}</Button>}>
    <Hint>{t('ciTrialIntro')}</Hint>
  </Section>

  const { origin } = value
  const docker = value.docker ?? { mirror: '', image: '' }
  const edit = (patch: Partial<CiTrialPolicy>) => onChange({ ...value, ...patch })
  const changeDocker = (patch: Partial<typeof docker>) => edit({ docker: { ...docker, ...patch } })
  return <Section title={t('ciTrialTitle')} action={<Button size="sm" onClick={() => onChange(undefined)}>{t('ciTrialClear')}</Button>}>
    <div className="dt-form">
      <div className="dt-switch-row">
        <span>{t('ciTrialEnable')}</span>
        <Switch label={t('ciTrialEnable')} checked={value.enabled} onChange={enabled => edit({ enabled })} />
      </div>
      <Hint>{t('ciTrialIntro')}</Hint>
      <div className="dt-grid2">
        <Field label={t('ciTrialProvider')}>
          <SegmentedControl label={t('ciTrialProvider')} value={origin.provider}
            options={[{ value: 'github', label: 'GitHub' }, { value: 'gitea', label: 'Gitea' }]}
            onChange={provider => edit({ origin: { provider, repository: origin.repository } })} />
        </Field>
        <Field label={t('ciTrialRepository')}>
          <Input className="dt-mono" value={origin.repository} required placeholder="owner/repo" spellCheck={false}
            onChange={event => edit({ origin: { ...origin, repository: event.target.value } })} />
        </Field>
      </div>
      {origin.provider === 'gitea' && <Field label={t('ciTrialBaseUrl')}>
        <Input className="dt-mono" value={origin.baseUrl ?? ''} required placeholder="https://git.example.com" spellCheck={false}
          onChange={event => edit({ origin: { ...origin, baseUrl: event.target.value } })} />
      </Field>}
      <div className="dt-grid3">
        <Field label={t('ciTrialBranch')}>
          <Input className="dt-mono" value={value.branch} required placeholder="main" spellCheck={false}
            onChange={event => edit({ branch: event.target.value })} />
        </Field>
        <Field label={t('ciTrialCheck')}>
          <Input value={value.check} required placeholder="lint" spellCheck={false} onChange={event => edit({ check: event.target.value })} />
        </Field>
        <Field label={t('ciTrialTimeout')}>
          <Input type="number" value={value.timeoutSeconds || ''} required min={5} max={600} step={1}
            onChange={event => edit({ timeoutSeconds: Number(event.target.value) })} />
        </Field>
      </div>
      <Field label={t('ciTrialMirror')} hint={t('ciTrialMirrorHelp')}>
        <Input className="dt-mono" value={docker.mirror} required placeholder="/srv/ci/widgets.git" spellCheck={false}
          onChange={event => changeDocker({ mirror: event.target.value })} />
      </Field>
      <Field label={t('ciTrialImage')} hint={t('ciTrialImageHelp')}>
        <Input className="dt-mono" value={docker.image} required placeholder="acme/ci@sha256:…" spellCheck={false}
          onChange={event => changeDocker({ image: event.target.value })} />
      </Field>
      <Field label={t('ciTrialArgv')} note={t('ciTrialArgvHelp')}>
        <textarea className="dt-textarea dt-mono" rows={3} value={value.argv.join('\n')} required spellCheck={false}
          placeholder={'/usr/bin/node\n--test'} onChange={event => edit({ argv: event.target.value.split('\n') })} />
      </Field>
    </div>
  </Section>
}
