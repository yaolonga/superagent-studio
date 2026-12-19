/** Write-only Source credential fields and safe projections shared by settings and panel drafts. */
import type { FieldSpec } from './kind.ts'

export type SecretEdit = string | { value: string } | { clear: true }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const credentialName = /^(?:token|(?:client|app|api)?secret|password|authorization|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token)$/i
export const isSecretKey = (key: string, fields: readonly FieldSpec[] = []): boolean =>
  credentialName.test(key) || fields.some(field => field.key === key && field.type === 'secret')
const filled = (value: unknown): boolean => typeof value === 'string' && !!value.trim()

/** Raw credentials never appear in a settings response, including uninstalled Source configs. */
export function redactSourceConfig(config: Record<string, unknown>, fields: readonly FieldSpec[] = []): Record<string, unknown> {
  const clean = (value: unknown): unknown => Array.isArray(value) ? value.map(clean) : record(value) ? redactSourceConfig(value) : value
  return Object.fromEntries(Object.entries(config).map(([key, value]) => [key, isSecretKey(key, fields) ? '' : clean(value)]))
}

/** A status flag is enough to render an empty write-only input without disclosing its current value. */
export function sourceSecretStatus(config: Record<string, unknown>, fields: readonly FieldSpec[] = []): Record<string, boolean> {
  const keys = new Set([...fields.filter(field => field.type === 'secret').map(field => field.key), ...Object.keys(config)
    .filter(key => isSecretKey(key, fields))])
  return Object.fromEntries([...keys].map(key => [key, filled(config[key])]))
}

/** Blank/omitted values keep credentials; raw nonempty strings remain compatible with existing managers. */
export function resolveSecretEdits(input: unknown, current: Record<string, unknown>, fields: readonly FieldSpec[] = []): unknown {
  if (!record(input)) return input
  const merged = { ...input }
  for (const key of new Set([...Object.keys(current), ...Object.keys(input), ...fields.map(field => field.key)])) {
    const value = input[key]
    if (isSecretKey(key, fields)) {
      if (record(value) && value.clear === true && Object.keys(value).length === 1) merged[key] = ''
      else {
        const next = record(value) && Object.keys(value).length === 1 && typeof value.value === 'string' ? value.value : value
        merged[key] = next === undefined || next === null || (typeof next === 'string' && (!next.trim() || next === '••••••'))
          ? current[key] ?? '' : next
      }
    } else if (record(value)) merged[key] = resolveSecretEdits(value, record(current[key]) ? current[key] : {})
  }
  return merged
}

export function clearsSourceSecret(input: unknown, fields: readonly FieldSpec[]): boolean {
  return record(input) && Object.entries(input).some(([key, value]) => isSecretKey(key, fields) && record(value)
    && value.clear === true && Object.keys(value).length === 1)
}

/** Credential updates are panel-only even for Sources whose credentials hot-reload without a setup restart. */
export function sourceSecretsChanged(before: Record<string, unknown>, after: Record<string, unknown>, fields: readonly FieldSpec[]): boolean {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].some(key => isSecretKey(key, fields)
    ? JSON.stringify(before[key] ?? '') !== JSON.stringify(after[key] ?? '')
    : record(before[key]) && record(after[key]) && sourceSecretsChanged(before[key], after[key], []))
}

/** Sanitize both the value and the baseline of legacy browser drafts before restoring or persisting them. */
export function safeSourceDraft<V>(value: V, fields: readonly FieldSpec[]): V {
  if (!record(value) || !record(value.config)) return value
  return { ...value, config: redactSourceConfig(value.config, fields) } as V
}
