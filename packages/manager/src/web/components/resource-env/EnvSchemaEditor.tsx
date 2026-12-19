import type { EnvFieldType, SkillEnvField } from '@shared/types'
import type { ReactNode } from 'react'

export interface EnvSchemaRow extends SkillEnvField {
  uid: string
}

let envUidSeq = 0
export function nextEnvRowUid(): string {
  return `env-row-${++envUidSeq}`
}

export function toEnvSchemaRows(fields: SkillEnvField[] = []): EnvSchemaRow[] {
  return fields.map((f) => ({ ...f, uid: nextEnvRowUid() }))
}

export function fromEnvSchemaRows(rows: EnvSchemaRow[]): SkillEnvField[] {
  return rows.map(({ uid: _uid, ...field }) => {
    const key = field.key.trim()
    const label = field.label.trim() || key
    const out: SkillEnvField = {
      key,
      label,
      type: field.type,
      required: Boolean(field.required),
    }
    if (field.placeholder !== undefined && field.placeholder !== '') out.placeholder = field.placeholder
    if (field.defaultValue !== undefined && field.defaultValue !== '') out.defaultValue = field.defaultValue
    return out
  })
}

interface EnvSchemaEditorProps {
  fields: EnvSchemaRow[]
  onChange: (next: EnvSchemaRow[]) => void
  title?: string
  subtitle?: ReactNode
  emptyText?: string
  addLabel?: string
  showPlaceholder?: boolean
}

export function EnvSchemaEditor({
  fields,
  onChange,
  title = '变量定义（供 Profile 独立填写与隔离）',
  subtitle,
  emptyText = '尚未定义环境变量。',
  addLabel = '+ 新增变量',
  showPlaceholder = false,
}: EnvSchemaEditorProps) {
  return (
    <div>
      <div className="row" style={{ marginBottom: 10 }}>
        <div>
          <div style={{ fontSize: 13, fontWeight: 600 }}>{title}</div>
          {subtitle ? (
            <div className="muted" style={{ fontSize: 12 }}>
              {subtitle}
            </div>
          ) : null}
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="sm"
          onClick={() =>
            onChange([
              ...fields,
              {
                uid: nextEnvRowUid(),
                key: '',
                label: '',
                type: 'text',
                required: false,
                placeholder: '',
              },
            ])
          }
        >
          {addLabel}
        </button>
      </div>

      {fields.length === 0 ? (
        <div className="muted" style={{ fontSize: 12.5 }}>
          {emptyText}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {fields.map((field, idx) => (
            <div
              key={field.uid}
              className="row"
              style={{
                gap: 8,
                padding: 10,
                borderRadius: 8,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-2)',
                flexWrap: 'wrap',
              }}
            >
              <input
                style={{ width: 150 }}
                value={field.key}
                placeholder="变量名 如 API_TOKEN"
                onChange={(e) => {
                  const next = [...fields]
                  next[idx] = { ...next[idx], key: e.target.value }
                  onChange(next)
                }}
              />
              <input
                style={{ width: 140 }}
                value={field.label}
                placeholder="显示名 如 访问令牌"
                onChange={(e) => {
                  const next = [...fields]
                  next[idx] = { ...next[idx], label: e.target.value }
                  onChange(next)
                }}
              />
              <select
                style={{ width: 100 }}
                value={field.type}
                onChange={(e) => {
                  const nextType = e.target.value as EnvFieldType
                  const next = [...fields]
                  let nextDefault = next[idx].defaultValue
                  if (nextType === 'boolean' && nextDefault !== 'true' && nextDefault !== 'false') {
                    nextDefault = undefined
                  } else if (
                    nextType === 'number' &&
                    nextDefault !== undefined &&
                    !/^-?\d+(?:\.\d+)?$/.test(nextDefault.trim())
                  ) {
                    nextDefault = undefined
                  }
                  next[idx] = {
                    ...next[idx],
                    type: nextType,
                    defaultValue: nextDefault,
                  }
                  onChange(next)
                }}
              >
                <option value="text">文本</option>
                <option value="secret">秘钥</option>
                <option value="number">数字</option>
                <option value="boolean">布尔</option>
              </select>

              {field.type === 'boolean' ? (
                <select
                  style={{ flex: 1, minWidth: 110 }}
                  value={field.defaultValue ?? ''}
                  onChange={(e) => {
                    const next = [...fields]
                    next[idx] = {
                      ...next[idx],
                      defaultValue: e.target.value ? e.target.value : undefined,
                    }
                    onChange(next)
                  }}
                >
                  <option value="">无默认值</option>
                  <option value="true">默认: true</option>
                  <option value="false">默认: false</option>
                </select>
              ) : (
                <input
                  style={{ flex: 1, minWidth: 110 }}
                  type={field.type === 'number' ? 'number' : 'text'}
                  step={field.type === 'number' ? 'any' : undefined}
                  value={field.defaultValue ?? ''}
                  placeholder={field.type === 'number' ? '默认数字（可选）' : '默认值（可选）'}
                  onChange={(e) => {
                    const next = [...fields]
                    next[idx] = { ...next[idx], defaultValue: e.target.value || undefined }
                    onChange(next)
                  }}
                />
              )}

              {showPlaceholder && field.type !== 'boolean' ? (
                <input
                  style={{ width: 130 }}
                  value={field.placeholder ?? ''}
                  placeholder="输入提示（可选）"
                  onChange={(e) => {
                    const next = [...fields]
                    next[idx] = { ...next[idx], placeholder: e.target.value || undefined }
                    onChange(next)
                  }}
                />
              ) : null}

              <label style={{ display: 'flex', gap: 4, alignItems: 'center', fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={Boolean(field.required)}
                  style={{ width: 'auto' }}
                  onChange={(e) => {
                    const next = [...fields]
                    next[idx] = { ...next[idx], required: e.target.checked }
                    onChange(next)
                  }}
                />
                必填
              </label>

              <button
                type="button"
                className="sm"
                onClick={() => onChange(fields.filter((_, i) => i !== idx))}
              >
                删除
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
