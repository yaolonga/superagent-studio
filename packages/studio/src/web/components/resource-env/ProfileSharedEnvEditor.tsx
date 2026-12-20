import type { EnvFieldType, ProfileSharedVar } from '@shared/types'
import { nextEnvRowUid } from './EnvSchemaEditor'

export interface ProfileSharedVarRow extends ProfileSharedVar {
  uid: string
}

export function toSharedVarRows(list: ProfileSharedVar[] = []): ProfileSharedVarRow[] {
  return list.map((item) => ({
    ...item,
    label: item.label ?? item.key,
    value: item.value ?? '',
    uid: nextEnvRowUid(),
  }))
}

export function fromSharedVarRows(rows: ProfileSharedVarRow[]): ProfileSharedVar[] {
  return rows.map(({ uid: _uid, hasSecret: _hs, ...item }) => {
    const key = item.key.trim()
    return {
      key,
      label: (item.label ?? '').trim() || key,
      type: item.type,
      value: item.value ?? '',
      ...(item.clearSecret ? { clearSecret: true } : {}),
    }
  })
}

interface ProfileSharedEnvEditorProps {
  vars: ProfileSharedVarRow[]
  onChange: (next: ProfileSharedVarRow[]) => void
  referencedKeys?: Set<string>
  onSave?: () => void
  saving?: boolean
}

export function ProfileSharedEnvEditor({
  vars,
  onChange,
  referencedKeys,
  onSave,
  saving = false,
}: ProfileSharedEnvEditorProps) {
  return (
    <div
      style={{
        padding: '12px 14px',
        borderRadius: 10,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        marginBottom: 14,
      }}
    >
      <div className="row" style={{ marginBottom: 8, alignItems: 'center', gap: 8 }}>
        <div>
          <div style={{ fontSize: 13, fontWeight: 600 }}>Profile 共享变量池（可被技能与 MCP 共用引用）</div>
          <div className="muted" style={{ fontSize: 12 }}>
            在此集中填写一次，下方的技能或 MCP 变量可直接切换为「引用共享」；修改此处后所有引用处自动同步。
          </div>
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="sm"
          onClick={() =>
            onChange([
              ...vars,
              {
                uid: nextEnvRowUid(),
                key: '',
                label: '',
                type: 'secret',
                value: '',
              },
            ])
          }
        >
          + 新增共享变量
        </button>
        {onSave ? (
          <button type="button" className="sm primary" disabled={saving} onClick={onSave}>
            {saving ? '保存中…' : '保存共享变量'}
          </button>
        ) : null}
      </div>

      {vars.length === 0 ? (
        <div className="muted" style={{ fontSize: 12.5 }}>
          尚未配置共享变量；当多个技能或 MCP 共用同一 Token / 地址时，可点右上角「+ 新增共享变量」集中管理。
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {vars.map((row, idx) => {
            const isSecret = row.type === 'secret'
            const isUsed = Boolean(row.key.trim() && referencedKeys?.has(row.key.trim()))
            return (
              <div
                key={row.uid}
                className="row"
                style={{
                  gap: 8,
                  padding: 8,
                  borderRadius: 8,
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-layer-1)',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                }}
              >
                <input
                  style={{ width: 145 }}
                  value={row.key}
                  placeholder="变量名 如 GITHUB_TOKEN"
                  onChange={(e) => {
                    const next = [...vars]
                    next[idx] = { ...next[idx], key: e.target.value }
                    onChange(next)
                  }}
                />
                <input
                  style={{ width: 130 }}
                  value={row.label ?? ''}
                  placeholder="说明 如 通用令牌"
                  onChange={(e) => {
                    const next = [...vars]
                    next[idx] = { ...next[idx], label: e.target.value }
                    onChange(next)
                  }}
                />
                <select
                  style={{ width: 92 }}
                  value={row.type}
                  onChange={(e) => {
                    const nextType = e.target.value as EnvFieldType
                    const next = [...vars]
                    let nextVal = next[idx].value ?? ''
                    if (nextType === 'boolean' && nextVal !== 'true' && nextVal !== 'false') {
                      nextVal = ''
                    } else if (
                      nextType === 'number' &&
                      nextVal !== '' &&
                      !/^-?\d+(?:\.\d+)?$/.test(nextVal.trim())
                    ) {
                      nextVal = ''
                    }
                    next[idx] = {
                      ...next[idx],
                      type: nextType,
                      value: nextVal,
                      ...(nextType !== 'secret' ? { hasSecret: undefined, clearSecret: undefined } : {}),
                    }
                    onChange(next)
                  }}
                >
                  <option value="text">文本</option>
                  <option value="secret">秘钥</option>
                  <option value="number">数字</option>
                  <option value="boolean">布尔</option>
                </select>

                {row.type === 'boolean' ? (
                  <select
                    style={{ flex: 1, minWidth: 120 }}
                    value={row.value ?? ''}
                    onChange={(e) => {
                      const next = [...vars]
                      next[idx] = { ...next[idx], value: e.target.value }
                      onChange(next)
                    }}
                  >
                    <option value="">未设置</option>
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : (
                  <input
                    style={{ flex: 1, minWidth: 140 }}
                    type={isSecret ? 'password' : row.type === 'number' ? 'number' : 'text'}
                    step={row.type === 'number' ? 'any' : undefined}
                    disabled={Boolean(isSecret && row.clearSecret)}
                    value={row.value ?? ''}
                    placeholder={
                      isSecret
                        ? row.clearSecret
                          ? '已标记清除'
                          : row.hasSecret
                            ? '已配置秘钥，留空保持不变'
                            : '填写共享秘钥'
                        : row.type === 'number'
                          ? '填写数字值'
                          : '填写共享变量值'
                    }
                    onChange={(e) => {
                      const next = [...vars]
                      next[idx] = { ...next[idx], value: e.target.value }
                      onChange(next)
                    }}
                  />
                )}

                {isSecret && row.hasSecret ? (
                  <label style={{ display: 'flex', gap: 4, alignItems: 'center', fontSize: 11.5 }}>
                    <input
                      type="checkbox"
                      checked={Boolean(row.clearSecret)}
                      style={{ width: 'auto' }}
                      onChange={(e) => {
                        const next = [...vars]
                        next[idx] = { ...next[idx], clearSecret: e.target.checked }
                        onChange(next)
                      }}
                    />
                    清除
                  </label>
                ) : null}

                {isUsed ? (
                  <span className="tag ok" style={{ fontSize: 10.5 }}>
                    引用中
                  </span>
                ) : null}

                <button
                  type="button"
                  className="sm"
                  onClick={() => onChange(vars.filter((_, i) => i !== idx))}
                >
                  删除
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
