/** Write-only credential editor. Empty input keeps the saved value; removal is a separate explicit action. */
import { Input } from '../controls.tsx'
import { usePanel } from '../provider.tsx'

export function SecretControl({ id, value, configured, placeholder, onChange }: {
  id?: string; value: unknown; configured: boolean; placeholder: string; onChange: (value: unknown) => void
}) {
  const { t } = usePanel()
  const clear = !!value && typeof value === 'object' && 'clear' in value && value.clear === true
  const text = typeof value === 'string' ? value : ''
  return <div>
    <Input id={id} type="password" value={text} disabled={clear} placeholder={placeholder} autoComplete="new-password"
      spellCheck={false} onChange={event => onChange(event.target.value)} />
    <small>{t(clear ? 'secretRemoveHint' : configured ? 'secretKeep' : 'secretUnset')}</small>
    {configured && <label className="dt-row-buttons">
      <input type="checkbox" checked={clear} onChange={event => onChange(event.target.checked ? { clear: true } : '')} />
      {t('secretRemove')}
    </label>}
    {text && <small>{t('secretMemoryOnly')}</small>}
  </div>
}
