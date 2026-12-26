import type { CatalogResponse, MarketResponse, PluginUpdateCheckResponse } from '@shared/types'
import { useEffect, useRef, useState } from 'react'
import { client } from '../api/client'

interface PluginsPageProps {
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

export function PluginsPage({ catalog, onToast, onConfirm, onMarkPendingRestart, onReload }: PluginsPageProps) {
  const [tab, setTab] = useState<'market' | 'downloaded'>('market')
  const [query, setQuery] = useState('')
  const [market, setMarket] = useState<MarketResponse | null>(null)
  const [marketBusy, setMarketBusy] = useState(false)
  const [showIndexes, setShowIndexes] = useState(false)
  const [indexInput, setIndexInput] = useState('')
  const [specInput, setSpecInput] = useState('')
  const [checkMsg, setCheckMsg] = useState('')
  const [pickedFile, setPickedFile] = useState<File | null>(null)
  const [busySpec, setBusySpec] = useState<string | null>(null)
  const [pluginUpdates, setPluginUpdates] = useState<Record<string, PluginUpdateCheckResponse>>({})
  const fileRef = useRef<HTMLInputElement>(null)

  const downloaded = catalog?.downloaded ?? []

  const search = async (q = query) => {
    setMarketBusy(true)
    try {
      setMarket(await client.market(q.trim(), 40))
    } catch (error: any) {
      onToast(error.message, true)
      setMarket({ indexes: [], total: 0, results: [], errors: [error.message] })
    } finally {
      setMarketBusy(false)
    }
  }

  useEffect(() => {
    if (tab === 'market' && !market && !marketBusy) search('')
  }, [tab])

  useEffect(() => {
    if (catalog) setIndexInput((catalog.catalog.market.indexes ?? []).join(', '))
  }, [catalog])

  const downloadFromMarket = async (spec: string) => {
    setBusySpec(spec)
    try {
      const res = await client.downloadPlugins([spec], 'market')
      if (!res.ok) {
        onToast((res.rejected ?? []).map((i: any) => i.error).join('; '), true)
      } else {
        onToast(`已下载 ${spec}${res.warnings?.length ? `（${res.warnings.join('; ')}）` : ''}`)
        await onReload()
        setMarket((prev) =>
          prev
            ? {
                ...prev,
                results: prev.results.map((item) =>
                  item.spec === spec ? { ...item, downloaded: true } : item,
                ),
              }
            : prev,
        )
      }
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusySpec(null)
    }
  }

  const addManual = async () => {
    const spec = specInput.trim()
    if (!spec) return
    setCheckMsg('校验中…')
    try {
      const check = await client.validatePlugins([spec])
      const first = check.checks[0]
      if (!first.ok) {
        setCheckMsg(`✗ ${first.error}`)
        return
      }
      setCheckMsg(`✓ ${first.name}@${first.version}${first.note ? ` · 注意：${first.note}` : ''}，开始下载…`)
      const res = await client.downloadPlugins([spec], 'manual')
      if (!res.ok) {
        setCheckMsg(`✗ ${(res.rejected ?? []).map((i: any) => i.error).join('; ')}`)
        return
      }
      setCheckMsg(`✓ 已下载 ${first.name}${res.warnings?.length ? ` · ${res.warnings.join('; ')}` : ''}`)
      setSpecInput('')
      await onReload()
    } catch (error: any) {
      setCheckMsg(`✗ ${error.message}`)
      onToast(error.message, true)
    }
  }

  const uploadArchive = async () => {
    if (!pickedFile) return
    setBusySpec('__upload__')
    setCheckMsg(`上传 ${pickedFile.name}（${(pickedFile.size / 1024).toFixed(0)} KB）…`)
    try {
      const response = await fetch(`/api/plugin/upload?filename=${encodeURIComponent(pickedFile.name)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: pickedFile,
      })
      const result = await response.json().catch(() => ({}))
      if (!response.ok || result.ok === false) {
        const reason =
          result.error ?? (result.rejected ?? []).map((i: any) => i.error).join('; ') ?? '上传失败'
        setCheckMsg(`✗ ${reason}`)
        return
      }
      setCheckMsg(
        `✓ 解压 ${result.files} 个文件（${result.format}），已注册 ${result.name}@${result.version}${result.isDshPlugin ? '' : ' · 注意：package.json 没有 dsh 字段'}`,
      )
      setPickedFile(null)
      if (fileRef.current) fileRef.current.value = ''
      await onReload()
    } catch (error: any) {
      setCheckMsg(`✗ ${error.message}`)
    } finally {
      setBusySpec(null)
    }
  }

  const removeDownloaded = async (name: string) => {
    const yes = await onConfirm({
      title: `移除 ${name}`,
      message: '会从本地插件库（plugin-store）里删掉它，已装到项目里的不受影响。',
      confirmLabel: '移除',
      danger: true,
    })
    if (!yes) return
    setBusySpec(name)
    try {
      await client.removePlugin(name)
      onToast(`已移除 ${name}`)
      await onReload()
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusySpec(null)
    }
  }

  const checkOnePlugin = async (name: string) => {
    setBusySpec(`check:${name}`)
    try {
      const res = await client.checkPluginUpdate(name)
      setPluginUpdates((prev) => ({ ...prev, [name]: res }))
      if (res.error) {
        onToast(`${name} 检查失败：${res.error}`, true)
      } else if (res.hasUpdate && res.latest) {
        onToast(`发现新版 ${name}@${res.latest}（当前 ${res.current}）`)
      } else {
        onToast(`${name} 已是最新（${res.current}）`)
      }
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusySpec(null)
    }
  }

  const applyPluginUpdate = async (name: string, version?: string | null) => {
    setBusySpec(`update:${name}`)
    try {
      const res = await client.updatePlugin(name, version || undefined)
      setPluginUpdates((prev) => {
        const next = { ...prev }
        delete next[name]
        return next
      })
      if (res.runningProfiles?.length) {
        onMarkPendingRestart(res.runningProfiles, `${name} 已更新至 ${res.to}`)
        onToast(`已更新 ${name} → ${res.to}；请按需手动重启相关项目`)
      } else {
        onToast(`已更新 ${name} → ${res.to}`)
      }
      await onReload()
    } catch (error: any) {
      onToast(error.message, true)
    } finally {
      setBusySpec(null)
    }
  }

  return (
    <>
      <div className="tabs">
        <button type="button" className={tab === 'market' ? 'active' : ''} onClick={() => setTab('market')}>
          插件市场
        </button>
        <button
          type="button"
          className={tab === 'downloaded' ? 'active' : ''}
          onClick={() => setTab('downloaded')}
        >
          已下载 <span className="count">{downloaded.length}</span>
        </button>
      </div>

      <div className="scroll-pane">
        {tab === 'market' ? (
          <>
            <div className="row" style={{ marginBottom: 14 }}>
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') search()
                }}
                placeholder="搜索插件名称或描述，例如 modlens / SSH / 市场"
                style={{ flex: 1, minWidth: 220 }}
              />
              <button type="button" className="primary" onClick={() => search()}>
                搜索
              </button>
              <button type="button" onClick={() => setShowIndexes((v) => !v)}>
                索引设置
              </button>
            </div>

            {showIndexes ? (
              <div className="card" style={{ marginBottom: 14 }}>
                <h2>市场索引（DSH format 1）</h2>
                <div className="row">
                  <input
                    value={indexInput}
                    onChange={(e) => setIndexInput(e.target.value)}
                    placeholder="索引 URL，逗号分隔"
                    style={{ flex: 1, minWidth: 260 }}
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      const indexes = indexInput
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean)
                      await client.setMarketIndexes(indexes)
                      await onReload()
                      onToast(`已保存 ${indexes.length} 个索引`)
                      search()
                    }}
                  >
                    保存
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      if (!catalog) return
                      await client.setMarketIndexes([catalog.defaultIndex])
                      await onReload()
                      onToast('已恢复默认索引')
                      search()
                    }}
                  >
                    恢复默认
                  </button>
                </div>
                <div className="hint">默认索引：{catalog?.defaultIndex ?? ''}</div>
              </div>
            ) : null}

            {marketBusy ? (
              <div className="skeleton" role="status">正在从市场拉取索引…</div>
            ) : !market ? (
              <div className="skeleton" role="status">正在加载市场索引…</div>
            ) : !market.results.length ? (
              <div className="muted">
                没有匹配的插件。{market.errors?.length ? market.errors.join('; ') : ''}
              </div>
            ) : (
              <>
                <div className="muted" style={{ marginBottom: 8 }}>
                  共 {market.total} 个结果{query ? '' : '（索引首页）'}
                  {market.errors?.length ? `（部分索引失败：${market.errors.join('; ')}）` : ''}
                </div>
                <table>
                  <thead>
                    <tr>
                      <th>插件</th>
                      <th>描述</th>
                      <th>最新</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {market.results.map((item) => (
                      <tr key={item.name}>
                        <td>
                          <div className="mono">{item.name}</div>
                          <div className="muted" style={{ fontSize: 11.5 }}>
                            {item.author ?? ''}
                          </div>
                        </td>
                        <td className="muted">{item.description}</td>
                        <td className="mono">{item.latest ?? '—'}</td>
                        <td>
                          {item.downloaded ? (
                            item.library === 'core' ? (
                              <span className="tag">核心</span>
                            ) : item.library === 'preset' ? (
                              <span className="tag ok">预置</span>
                            ) : (
                              <span className="tag ok">已下载</span>
                            )
                          ) : (
                            <button
                              type="button"
                              disabled={busySpec === item.spec}
                              onClick={() => downloadFromMarket(item.spec)}
                            >
                              {busySpec === item.spec ? '处理中…' : '下载'}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </>
        ) : (
          <>
            <div className="card" style={{ marginBottom: 14 }}>
              <h2>手动导入</h2>
              <p className="muted" style={{ margin: '0 0 12px' }}>
                三种方式：<b>包名@版本</b>（从 npm 下载）、<b>link:/绝对路径</b>（目录形式）、
                <b>上传压缩包</b>
                （zip / tar.gz，解压到本地库）。
              </p>
              <div className="row">
                <input
                  value={specInput}
                  onChange={(e) => setSpecInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') addManual()
                  }}
                  placeholder="例如 dshmarket@1.84.2 或 link:/path/to/plugin"
                  style={{ flex: 1, minWidth: 240 }}
                />
                <button type="button" className="primary" onClick={addManual}>
                  校验并下载
                </button>
              </div>
              <div className="separator">
                <span>或</span>
              </div>
              <div className="row">
                <input
                  ref={fileRef}
                  type="file"
                  accept=".zip,.tar.gz,.tgz"
                  style={{ display: 'none' }}
                  onChange={(e) => setPickedFile(e.target.files?.[0] ?? null)}
                />
                <button type="button" onClick={() => fileRef.current?.click()}>
                  选择压缩包
                </button>
                <span className={`file-name${pickedFile ? ' picked' : ''}`}>
                  {pickedFile
                    ? `${pickedFile.name} · ${(pickedFile.size / 1024).toFixed(0)} KB`
                    : '未选择文件'}
                </span>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  disabled={!pickedFile || busySpec === '__upload__'}
                  onClick={uploadArchive}
                >
                  {busySpec === '__upload__' ? '处理中…' : '上传并解压'}
                </button>
              </div>
              {checkMsg ? <div className="hint">{checkMsg}</div> : null}
            </div>

            <div className="card">
              <h2>
                已下载 <span className="count">{downloaded.length}</span>
              </h2>
              <p className="muted" style={{ margin: '0 0 10px' }}>
                只有下载到本地的插件才会出现在「新建项目」的可选列表里；存放在{' '}
                <code>{catalog?.storePath ?? ''}</code>。
              </p>
              <table>
                <thead>
                  <tr>
                    <th>插件</th>
                    <th>版本</th>
                    <th>来源</th>
                    <th>状态</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {downloaded.length ? (
                    downloaded.map((item) => (
                      <tr key={item.name}>
                        <td className="mono">
                          {item.name}
                          {item.title ? (
                            <div className="muted plugin-title" title={item.title}>
                              {item.title}
                            </div>
                          ) : null}
                        </td>
                        <td className="mono">{item.version}</td>
                        <td className="muted">
                          {item.source}
                          {!item.present ? (
                            <div style={{ fontSize: 11 }}>{item.note || '未缓存，安装时需要联网'}</div>
                          ) : null}
                        </td>
                        <td>
                          {item.core ? (
                            <span className="tag">核心</span>
                          ) : item.present ? (
                            <span className="tag ok">已缓存</span>
                          ) : (
                            <span className="tag warn">在项目内装</span>
                          )}
                        </td>
                        <td>
                          <div className="row" style={{ gap: 6, flexWrap: 'nowrap', justifyContent: 'flex-end' }}>
                            {item.name === 'dsh-superagent' || item.core ? (
                              <a className="btn sm" href="#/g/updates">
                                检查更新
                              </a>
                            ) : (
                              <>
                                {!item.spec.startsWith('link:') ? (
                                  pluginUpdates[item.name]?.hasUpdate && pluginUpdates[item.name]?.latest ? (
                                    <button
                                      type="button"
                                      className="sm primary"
                                      disabled={busySpec === `update:${item.name}`}
                                      onClick={() => applyPluginUpdate(item.name, pluginUpdates[item.name]?.latest)}
                                    >
                                      {busySpec === `update:${item.name}`
                                        ? '更新中…'
                                        : `更新到 ${pluginUpdates[item.name]?.latest}`}
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="sm"
                                      disabled={busySpec === `check:${item.name}`}
                                      onClick={() => checkOnePlugin(item.name)}
                                    >
                                      {busySpec === `check:${item.name}`
                                        ? '检查中…'
                                        : pluginUpdates[item.name] && !pluginUpdates[item.name]?.error
                                          ? '已是最新'
                                          : '检查更新'}
                                    </button>
                                  )
                                ) : null}
                                <button
                                  type="button"
                                  className="sm danger"
                                  disabled={busySpec === item.name || busySpec === `update:${item.name}`}
                                  onClick={() => removeDownloaded(item.name)}
                                >
                                  {busySpec === item.name ? '处理中…' : '移除'}
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={5} className="muted">
                        还没有下载任何插件：去「插件市场」搜索，或在上面的手动导入里添加
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </>
  )
}
