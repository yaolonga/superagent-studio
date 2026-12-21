import type { EnvFieldType, ProfileSharedVar, SkillEnvField } from '@shared/types'

interface EnvFieldInputProps {
  id: string
  field: SkillEnvField
  value: string
  onChange: (next: string) => void
  isConfiguredSecret?: boolean
  isCleared?: boolean
  onToggleClearSecret?: (clear: boolean) => void
  sharedVars?: ProfileSharedVar[]
  sharedRef?: string
  onChangeSharedRef?: (sharedKey: string | undefined) => void
}

const TYPE_LABEL: Record<EnvFieldType, string> = {
  text: '',
  secret: '秘钥',
  number: '数字',
  boolean: '布尔',
}

export function EnvFieldInput({
  id,
  field,
  value,
  onChange,
  isConfiguredSecret = false,
  isCleared = false,
  onToggleClearSecret,
  sharedVars,
  sharedRef,
  onChangeSharedRef,
}: EnvFieldInputProps) {
  const isSecret = field.type === 'secret'
  const typeTag = TYPE_LABEL[field.type]
  const effectiveBool = value !== '' ? value : (field.defaultValue ?? '')
  const validSharedVars = (sharedVars ?? []).filter((v) => v.key.trim() !== '')
  const canUseShared = Boolean(onChangeSharedRef && (validSharedVars.length > 0 || sharedRef))
  const activeSharedVar = sharedRef ? validSharedVars.find((v) => v.key.trim() === sharedRef) : undefined

  const sharedStatusText = (() => {
    if (!sharedRef) return ''
    if (!activeSharedVar) return `引用的共享变量「${sharedRef}」已不在列表中，请重新选择或改回独立填写`
    if (activeSharedVar.type === 'secret') {
      if (activeSharedVar.clearSecret) return '共享秘钥已标记清除'
      if (activeSharedVar.value || activeSharedVar.hasSecret) return '共享秘钥已配置'
      return '共享秘钥尚未填写值'
    }
    return activeSharedVar.value ? `当前值：${activeSharedVar.value}` : '当前共享值为空'
  })()

  return (
    <div className="field">
      <label htmlFor={id} style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span>
          {field.label} (<span className="mono">{field.key}</span>){field.required ? ' *' : ''}
        </span>
        {typeTag ? (
          <span className="tag" style={{ fontSize: 10.5, padding: '1px 6px' }}>
            {typeTag}
          </span>
        ) : null}
        {canUseShared && onChangeSharedRef ? (
          <select
            aria-label={`${field.key} 变量来源`}
            style={{
              width: 'auto',
              marginLeft: 'auto',
              fontSize: 11.5,
              padding: '2px 6px',
              height: 24,
            }}
            value={sharedRef ?? ''}
            onChange={(e) => onChangeSharedRef(e.target.value || undefined)}
          >
            <option value="">独立填写</option>
            {validSharedVars.map((sv) => {
              const sk = sv.key.trim()
              const title = sv.label && sv.label !== sk ? `${sv.label} (${sk})` : sk
              return (
                <option key={sk} value={sk}>
                  共享: {title}
                </option>
              )
            })}
            {sharedRef && !activeSharedVar ? (
              <option value={sharedRef}>共享: {sharedRef}（缺失）</option>
            ) : null}
          </select>
        ) : null}
      </label>

      {sharedRef ? (
        <div
          id={id}
          className="row"
          style={{
            gap: 8,
            padding: '7px 10px',
            borderRadius: 8,
            border: `1px solid ${activeSharedVar ? 'var(--dsw-alias-border-l2)' : 'var(--dsw-alias-state-warn-primary)'}`,
            background: 'var(--dsw-alias-bg-layer-1)',
            fontSize: 12.5,
          }}
        >
          <span className={`tag ${activeSharedVar ? 'ok' : 'warn'} mono`} style={{ fontSize: 11 }}>
            共享 · {sharedRef}
          </span>
          <span className="muted" style={{ fontSize: 12 }}>
            {sharedStatusText}
          </span>
        </div>
      ) : field.type === 'boolean' ? (
        <div
          id={id}
          className="row"
          style={{
            gap: 6,
            padding: '5px 8px',
            borderRadius: 8,
            border: '1px solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-bg-layer-1)',
          }}
        >
          {(['true', 'false'] as const).map((opt) => {
            const active = effectiveBool === opt
            const isInherited = value === '' && field.defaultValue === opt
            return (
              <button
                key={opt}
                type="button"
                className={`sm${active ? ' primary' : ''}`}
                style={isInherited ? { opacity: 0.78, borderStyle: 'dashed' } : undefined}
                onClick={() => onChange(opt)}
              >
                {opt}
                {isInherited ? ' (默认)' : ''}
              </button>
            )
          })}
          {!field.required && value !== '' ? (
            <button type="button" className="sm" style={{ marginLeft: 'auto' }} onClick={() => onChange('')}>
              {field.defaultValue !== undefined ? '恢复默认' : '清空'}
            </button>
          ) : value === '' && field.defaultValue === undefined ? (
            <span className="muted" style={{ fontSize: 11.5, marginLeft: 'auto' }}>
              未设置
            </span>
          ) : null}
        </div>
      ) : (
        <input
          id={id}
          type={isSecret ? 'password' : field.type === 'number' ? 'number' : 'text'}
          step={field.type === 'number' ? 'any' : undefined}
          value={value}
          disabled={isCleared}
          onChange={(e) => onChange(e.target.value)}
          placeholder={
            isSecret
              ? isCleared
                ? '已标记为清除'
                : isConfiguredSecret
                  ? '已配置秘钥，留空保持不变'
                  : field.placeholder || '填写秘钥'
              : field.placeholder || (field.defaultValue !== undefined ? `默认: ${field.defaultValue}` : '')
          }
        />
      )}

      {isSecret && isConfiguredSecret && onToggleClearSecret ? (
        <label
          style={{
            display: 'flex',
            gap: 6,
            alignItems: 'center',
            fontSize: 11.5,
            marginTop: 4,
          }}
        >
          <input
            type="checkbox"
            checked={isCleared}
            style={{ width: 'auto' }}
            onChange={(e) => onToggleClearSecret(e.target.checked)}
          />
          清除已保存秘钥
        </label>
      ) : null}
    </div>
  )
}
