import type { CatalogResponse, OverviewResponse, ProviderConfig, RestartSummary } from '@shared/types'
import { useState } from 'react'
import { client } from '../api/client'
import { Dropdown } from '../components/Dropdown'
import { Icon } from '../components/Icons'

const API_TYPES = [
  { value: 'openai-completions', label: 'OpenAI 兼容模式（chat completions）' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
]

const autoApiKeyEnv = (name: string) => {
  const cleaned = name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (!cleaned) return ''
  const base = /^[0-9]/.test(cleaned) ? `PROVIDER_${cleaned}` : cleaned
  return base.endsWith('_API_KEY') ? base : `${base}_API_KEY`
}

const restartNote = (result?: RestartSummary) => {
  const done = result?.restarted?.length ? `，已重启 ${result.restarted.join('、')}` : ''
  const skipped = result?.skipped?.length
    ? `；未重启 ${result.skipped.map((item) => `${item.name}（${item.reason}）`).join('、')}`
    : ''
  return done + skipped
}

interface ProviderDraft {
  mode: 'new' | 'edit'
  name: string
  displayName: string
  baseURL: string
  apiKeyEnv: string
  api: string
  key: string
  keyConfigured: boolean
  models: string[]
  picker?: { models: string[]; selected: Set<string>; query: string }
}

interface ModelsPageProps {
  overview: OverviewResponse | null
  catalog: CatalogResponse | null
  onToast: (msg: string, err?: boolean) => void
  onConfirm: (opts: {
    title: string
    message: string
    confirmLabel?: string
    danger?: boolean
  }) => Promise<boolean>
  onMarkPendingRestart: (names: string[], reason: string) => void
  onReload: () => Promise<void>
}

export function ModelsPage({
  overview,
  catalog,
  onToast,
  onConfirm,
  onMarkPendingRestart,
  onReload,
}: ModelsPageProps) {
  const providers = catalog?.providers?.providers ?? []
  const shared = catalog?.providers?.default ?? overview?.models
  const defaultName = overview?.models?.provider ?? ''

  const [selProvider, setSelProvider] = useState(shared?.provider ?? '')
  const [selModel, setSelModel] = useState(shared?.model ?? '')
  const [savingDefault, setSavingDefault] = useState(false)
  const [syncingProfiles, setSyncingProfiles] = useState(false)
  const [draft, setDraft] = useState<ProviderDraft | null>(null)
  const [busyModal, setBusyModal] = useState(false)

  const providerOptions = providers.map((p) => ({ value: p.name, label: p.displayName || p.name }))
  const activeProvider = providers.find((p) => p.name === selProvider)

  const notifyRestartEffect = (baseMsg: string, res: RestartSummary | undefined, reason: string) => {
    const restartedNote = restartNote(res)
    if (restartedNote) {
      onToast(`${baseMsg}${restartedNote}`)
      return
    }
    const pending = res?.pendingRestartProfiles ?? []
    if (pending.length) {
      onMarkPendingRestart(pending, reason)
      onToast(`${baseMsg}；已标记 ${pending.join('、')} 待手动重启后生效`)
    } else {
      onToast(`${baseMsg}（不会自动重启项目，后续启动将加载最新配置）`)
    }
  }

  const saveDefault = async () => {
    if (!selProvider || !selModel.trim()) {
      onToast('provider 和模型都要选', true)
      return
    }
    setSavingDefault(true)
    try {
      const res = await client.saveDefaultModel(selProvider, selModel.trim(), false)
      notifyRestartEffect(
        `已保存 ${res.provider} / ${res.model}`,
        res,
        `默认模型已切换为 ${res.provider} / ${res.model}`,
      )
      await onReload()
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setSavingDefault(false)
    }
  }

  const openEdit = (p: ProviderConfig) => {
    setDraft({
      mode: 'edit',
      name: p.name,
      displayName: p.displayName || p.name,
      baseURL: p.baseURL ?? '',
      apiKeyEnv: p.apiKeyEnv ?? '',
      api: p.api || 'openai-completions',
      key: '',
      keyConfigured: Boolean(p.keyConfigured),
      models: [...(p.models ?? [])],
    })
  }

  const removeProvider = async (name: string) => {
    const yes = await onConfirm({
      title: `删除 provider ${name}`,
      message: '会从共享模型层 models.patch.yml 里移除它；运行中的相关项目不会自动重启，需稍后手动重启生效。',
      confirmLabel: '删除',
      danger: true,
    })
    if (!yes) return
    try {
      const res = await client.removeProvider(name, false)
      notifyRestartEffect(`已删除 ${name}`, res, `已移除模型 provider ${name}`)
      await onReload()
    } catch (error: any) {
      onToast(error.message, true)
    }
  }

  const loadRemoteModels = async () => {
    if (!draft) return
    setBusyModal(true)
    try {
      const envName = draft.apiKeyEnv.trim() || autoApiKeyEnv(draft.name)
      const res = await client.fetchProviderModels({
        baseURL: draft.baseURL.trim(),
        apiKeyEnv: envName,
        key: draft.key,
        api: draft.api,
      })
      const source =
        ({ form: '表单里的密钥', 'env.local': 'env.local', none: '没有可用密钥' } as Record<string, string>)[
          res.keySource
        ] ?? res.keySource
      if (!res.models.length) {
        onToast(`拉取失败（密钥来源：${source}）${res.errors?.length ? `：${res.errors[0]}` : ''}`, true)
        return
      }
      setDraft({ ...draft, picker: { models: res.models, selected: new Set(), query: '' } })
      onToast(`远端返回 ${res.models.length} 个模型（密钥来源：${source}），选择后回填`)
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusyModal(false)
    }
  }

  const saveDraft = async () => {
    if (!draft) return
    setBusyModal(true)
    try {
      const envName = draft.apiKeyEnv.trim() || autoApiKeyEnv(draft.name)
      const provider = {
        name: draft.name.trim(),
        displayName: draft.displayName.trim() || draft.name.trim(),
        baseURL: draft.baseURL.trim(),
        apiKeyEnv: envName,
        api: draft.api,
        models: [...new Set(draft.models.map((m) => m.trim()).filter(Boolean))],
      }
      const isEdit = draft.mode === 'edit'
      const res = await client.saveProvider(provider, draft.key.trim(), false)
      notifyRestartEffect(
        `已保存 provider ${provider.name}`,
        res,
        `模型 provider ${provider.name} 已${isEdit ? '更新' : '添加'}`,
      )
      setDraft(null)
      await onReload()
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusyModal(false)
    }
  }

  const syncAllProfiles = async () => {
    setSyncingProfiles(true)
    try {
      const res = await client.syncModels()
      const note = restartNote(res)
      onToast(note ? `已同步公共 provider${note}` : '没有可重启的空闲项目')
      await onReload()
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setSyncingProfiles(false)
    }
  }

  return (
    <div className="models-page">
      <div className="card models-card">
        <div className="card-head">
          <h2>公共 provider</h2>
          <span className="spacer" />
          <button type="button" className="sm" disabled={syncingProfiles} onClick={syncAllProfiles}>
            {syncingProfiles ? '同步中…' : '同步到项目'}
          </button>
          <button
            type="button"
            className="icon-btn"
            title="新增 provider"
            onClick={() =>
              setDraft({
                mode: 'new',
                name: '',
                displayName: '',
                baseURL: '',
                apiKeyEnv: '',
                api: 'openai-completions',
                key: '',
                keyConfigured: false,
                models: [],
              })
            }
          >
            ＋
          </button>
        </div>

        <div className="row" style={{ marginBottom: 14 }}>
          <span className="muted" style={{ fontSize: 11.5, minWidth: 56 }}>
            默认模型
          </span>
          <div style={{ width: 200 }}>
            <Dropdown
              aria-label="默认模型提供商"
              value={selProvider}
              options={providerOptions}
              placeholder="选择模型提供商"
              onChange={(v) => {
                setSelProvider(v)
                setSelModel('')
              }}
            />
          </div>
          <div style={{ flex: 1, minWidth: 200, maxWidth: 360 }}>
            {activeProvider?.models.length ? (
              <Dropdown
                aria-label="默认模型"
                value={selModel}
                options={activeProvider.models.map((m) => ({ value: m, label: m }))}
                placeholder="选择模型"
                onChange={setSelModel}
              />
            ) : (
              <input
                value={selModel}
                onChange={(e) => setSelModel(e.target.value)}
                placeholder={selProvider ? '该 provider 未声明模型，手动填写' : '先选择 provider'}
              />
            )}
          </div>
          <button type="button" disabled={savingDefault} onClick={saveDefault}>
            {savingDefault ? '处理中…' : '保存'}
          </button>
        </div>

        <div className="models-provider-list">
          {providers.length ? (
            providers.map((provider) => (
              <div key={provider.name} className="provider-card">
                <div className="pc-main">
                  <div className="pc-name">
                    {provider.displayName || provider.name}{' '}
                    {provider.name === defaultName ? <span className="tag ok">默认</span> : null}
                  </div>
                  <div className="pc-id">{provider.name}</div>
                </div>
                <button type="button" className="icon-btn" title="编辑" onClick={() => openEdit(provider)}>
                  <Icon name="config" size={15} />
                </button>
                <button
                  type="button"
                  className="icon-btn danger"
                  title="删除"
                  onClick={() => removeProvider(provider.name)}
                >
                  <Icon name="trash" size={15} />
                </button>
              </div>
            ))
          ) : (
            <div className="muted">还没有 provider</div>
          )}
        </div>
      </div>

      {draft && !draft.picker ? (
        <div className="modal open">
          <div className="modal-card">
            <div className="modal-head">
              <h2>{draft.mode === 'edit' ? '编辑 provider' : '新增 provider'}</h2>
              <span style={{ flex: 1 }} />
              <button type="button" className="icon-btn" title="关闭" onClick={() => setDraft(null)}>
                ✕
              </button>
            </div>
            <div className="modal-body">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 12 }}>
                <div className="field">
                  <label>Provider ID（小写字母/数字/横线）</label>
                  <input
                    value={draft.name}
                    disabled={draft.mode === 'edit'}
                    placeholder="例如：my-provider"
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label>显示名称</label>
                  <input
                    value={draft.displayName}
                    placeholder="例如：My Provider"
                    onChange={(e) => setDraft({ ...draft, displayName: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label htmlFor="provider-api-type">API 类型</label>
                  <Dropdown
                    id="provider-api-type"
                    value={draft.api}
                    options={API_TYPES}
                    onChange={(api) => setDraft({ ...draft, api })}
                  />
                </div>
                <div className="field">
                  <label>Base URL</label>
                  <input
                    value={draft.baseURL}
                    placeholder="https://api.example.com/v1"
                    onChange={(e) => setDraft({ ...draft, baseURL: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label>
                    API Key（{draft.keyConfigured ? '已配置，留空则不修改' : '未配置'}）
                    {draft.apiKeyEnv || autoApiKeyEnv(draft.name) ? (
                      <span className="muted mono" style={{ marginLeft: 8, fontWeight: 400 }}>
                        自动变量：{draft.apiKeyEnv || autoApiKeyEnv(draft.name)}
                      </span>
                    ) : null}
                  </label>
                  <input
                    type="password"
                    value={draft.key}
                    placeholder={
                      draft.keyConfigured
                        ? '已保存在 env.local，留空保持不变'
                        : '自动生成变量并写入 env.local'
                    }
                    onChange={(e) => setDraft({ ...draft, key: e.target.value })}
                  />
                </div>
              </div>
              <div>
                <div className="row" style={{ marginBottom: 8 }}>
                  <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }}>模型</span>
                  <span style={{ flex: 1 }} />
                  <button type="button" disabled={busyModal} onClick={loadRemoteModels}>
                    从远端加载
                  </button>
                  <button type="button" onClick={() => setDraft({ ...draft, models: [...draft.models, ''] })}>
                    ＋ 添加一行
                  </button>
                </div>
                <div className="model-rows">
                  {draft.models.length ? (
                    draft.models.map((m, idx) => (
                      <div key={idx} className="model-row">
                        <input
                          value={m}
                          placeholder="模型 ID"
                          onChange={(e) => {
                            const next = [...draft.models]
                            next[idx] = e.target.value
                            setDraft({ ...draft, models: next })
                          }}
                        />
                        <button
                          type="button"
                          className="icon-btn danger"
                          title="删除这一行"
                          onClick={() =>
                            setDraft({ ...draft, models: draft.models.filter((_, i) => i !== idx) })
                          }
                        >
                          <Icon name="trash" size={14} />
                        </button>
                      </div>
                    ))
                  ) : (
                    <div className="muted" style={{ fontSize: 12 }}>
                      还没有模型，添加一行或从远端加载
                    </div>
                  )}
                </div>
              </div>
            </div>
            <div className="modal-foot">
              <span className="muted" style={{ flex: 1 }}>
                保存后需重启相关项目生效
              </span>
              <button type="button" onClick={() => setDraft(null)}>
                取消
              </button>
              <button type="button" className="primary" disabled={busyModal} onClick={saveDraft}>
                {busyModal ? '处理中…' : draft.mode === 'edit' ? '保存修改' : '添加 provider'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {draft?.picker ? (
        <div className="modal open">
          <div className="modal-card">
            <div className="modal-head">
              <button
                type="button"
                className="icon-btn"
                title="返回"
                onClick={() => setDraft({ ...draft, picker: undefined })}
              >
                ←
              </button>
              <h2>从远端选择模型</h2>
              <span style={{ flex: 1 }} />
              <span className="muted" style={{ fontSize: 11.5 }}>
                已选 <b>{draft.picker.selected.size}</b> 个
              </span>
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                aria-label="关闭"
                onClick={() => setDraft(null)}
              >
                ✕
              </button>
            </div>
            <div className="modal-body">
              <div className="row">
                <input
                  value={draft.picker.query}
                  placeholder="筛选模型 ID"
                  style={{ flex: 1, minWidth: 200 }}
                  onChange={(e) =>
                    setDraft({ ...draft, picker: { ...draft.picker!, query: e.target.value } })
                  }
                />
                <button
                  type="button"
                  onClick={() => {
                    const existing = new Set(draft.models)
                    const next = new Set(draft.picker!.selected)
                    const needle = draft.picker!.query.trim().toLowerCase()
                    for (const m of draft.picker!.models) {
                      if (!existing.has(m) && (!needle || m.toLowerCase().includes(needle))) next.add(m)
                    }
                    setDraft({ ...draft, picker: { ...draft.picker!, selected: next } })
                  }}
                >
                  全选
                </button>
                <button
                  type="button"
                  onClick={() => setDraft({ ...draft, picker: { ...draft.picker!, selected: new Set() } })}
                >
                  清空
                </button>
              </div>
              <div className="plugin-list">
                {draft.picker.models
                  .filter(
                    (m) =>
                      !draft.picker!.query.trim() ||
                      m.toLowerCase().includes(draft.picker!.query.trim().toLowerCase()),
                  )
                  .map((model) => {
                    const exists = draft.models.includes(model)
                    const picked = draft.picker!.selected.has(model)
                    return (
                      <label
                        key={model}
                        className={`plugin-row${picked ? ' picked' : ''}${exists ? ' disabled' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={picked || exists}
                          disabled={exists}
                          onChange={(e) => {
                            const next = new Set(draft.picker!.selected)
                            if (e.target.checked) next.add(model)
                            else next.delete(model)
                            setDraft({ ...draft, picker: { ...draft.picker!, selected: next } })
                          }}
                        />
                        <span className="pname">{model}</span>
                        {exists ? <span className="pver">已添加</span> : null}
                      </label>
                    )
                  })}
              </div>
            </div>
            <div className="modal-foot">
              <span className="muted" style={{ flex: 1 }}>
                远端共 {draft.picker.models.length} 个，只回填勾选的
              </span>
              <button type="button" onClick={() => setDraft({ ...draft, picker: undefined })}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  const merged = [...draft.models]
                  for (const m of draft.picker!.selected) if (!merged.includes(m)) merged.push(m)
                  const count = draft.picker!.selected.size
                  setDraft({ ...draft, models: merged, picker: undefined })
                  onToast(`已回填 ${count} 个模型，记得保存`)
                }}
              >
                回填所选
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
