import { SOURCE_LIST } from '@shared/sources'
import { type CatalogResponse, type OverviewResponse, type ScopeConflict, isProfileUp } from '@shared/types'
import { dotClass, profileLabel } from '../components/Sidebar'

const CONFLICT_LABELS: Record<string, string> = {
  repo: '仓库',
  clone: 'clone 目录',
  port: '端口',
  ...Object.fromEntries(
    SOURCE_LIST.flatMap((s) => [
      [s.chatConflictKind, s.chatConflictLabel],
      [s.broadConflictKind, s.broadConflictLabel],
      [s.directConflictKind, s.directConflictLabel],
    ]),
  ),
}

interface OverviewPageProps {
  overview: OverviewResponse
  catalog: CatalogResponse | null
  conflicts: ScopeConflict[]
  busyProfiles: Map<string, string>
  onNavigate: (hash: string) => void
  onServiceAction: (name: string, action: 'start' | 'stop' | 'restart') => void
  onRemoveProfile: (name: string) => void
}

export function OverviewPage({
  overview,
  catalog,
  conflicts,
  busyProfiles,
  onNavigate,
  onServiceAction,
  onRemoveProfile,
}: OverviewPageProps) {
  const profiles = overview.profiles ?? []
  const ready = profiles.filter((p) => p.health?.state === 'ready').length

  return (
    <>
      {conflicts.length ? (
        <div
          className="card"
          style={{ borderColor: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent)' }}
        >
          <h2>来源作用域冲突</h2>
          <p className="muted" style={{ margin: '0 0 10px' }}>
            机器人身份是全局共用的，所以每个 profile 必须独占仓库 / 飞书群 / clone 目录。下面这些被多个
            profile 同时占用：
          </p>
          <table>
            <thead>
              <tr>
                <th>资源</th>
                <th>值</th>
                <th>占用的 profile</th>
              </tr>
            </thead>
            <tbody>
              {conflicts.map((item) => (
                <tr key={`${item.kind}-${item.value}`}>
                  <td>{CONFLICT_LABELS[item.kind] ?? item.kind}</td>
                  <td className="mono">{item.value}</td>
                  <td>{item.profiles.join('、')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <div className="tiles">
        <div className="tile">
          <div className="k">profile</div>
          <div className="v">
            {ready} / {profiles.length}
          </div>
          <div className="d">就绪 / 总数</div>
        </div>
        <div className="tile">
          <div className="k">默认模型</div>
          <div className="v">{overview.models.model ?? '—'}</div>
          {overview.models.provider ? <div className="d">{overview.models.provider}</div> : null}
        </div>
        <div className="tile">
          <div className="k">公共 provider</div>
          <div className="v">{catalog?.providers?.providers?.length ?? overview.models.providers.length}</div>
          <div className="d">共享模型层</div>
        </div>
        <div className="tile">
          <div className="k">已下载插件</div>
          <div className="v">{catalog?.downloaded?.length ?? 0}</div>
          <div className="d">可用于创建 profile</div>
        </div>
      </div>

      <div className="card">
        <h2>项目一览</h2>
        <table>
          <thead>
            <tr>
              <th>profile</th>
              <th>端口</th>
              <th>仓库</th>
              <th>来源</th>
              <th>健康</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {profiles.map((p) => {
              const st = p.health?.state ?? 'unknown'
              const up = isProfileUp(st)
              const busyText = busyProfiles.get(p.name)
              return (
                <tr
                  key={p.name}
                  className={busyText ? 'row-busy' : 'clickable'}
                  onClick={() => {
                    if (!busyText) onNavigate(`#/p/${p.name}/overview`)
                  }}
                >
                  <td>
                    {busyText ? <span className="spinner" /> : <span className={`dot ${dotClass(st)}`} />}{' '}
                    {profileLabel(p)}
                    {p.alias ? (
                      <div className="muted mono" style={{ fontSize: 11 }}>
                        {p.name}
                      </div>
                    ) : null}
                  </td>
                  <td className="mono">{p.port ?? '—'}</td>
                  <td className="mono">{p.repo ?? '未登记'}</td>
                  <td>
                    <div className="sub-tags">
                      {SOURCE_LIST.filter((s) => p.enabledSources?.[s.id] ?? p[s.id]).map((s) => (
                        <span key={s.id} className="tag ok">
                          {s.label}
                        </span>
                      ))}
                      {!SOURCE_LIST.some((s) => p.enabledSources?.[s.id] ?? p[s.id]) ? (
                        <span className="tag">关</span>
                      ) : null}
                    </div>
                  </td>
                  <td>
                    {busyText ? (
                      <span className="tag warn">{busyText}</span>
                    ) : (
                      <>
                        {st}
                        {p.health?.detail ? (
                          <div className="muted" style={{ fontSize: 11.5 }}>
                            {p.health.detail}
                          </div>
                        ) : null}
                        {p.health?.github ||
                        SOURCE_LIST.some(
                          (s) =>
                            (p.enabledSources?.[s.id] ?? p[s.id]) &&
                            (p.health?.sources?.[s.id] ?? p.health?.[s.id]),
                        ) ? (
                          <div className="sub-tags">
                            {p.health?.github ? (
                              <span
                                className={`tag ${p.health.github === 'ready' || p.health.github === 'ok' ? 'ok' : 'warn'}`}
                              >
                                {p.repository?.provider ?? '代码库'}
                                : {p.health.github}
                              </span>
                            ) : null}
                            {SOURCE_LIST.map((s) => {
                              const enabled = p.enabledSources?.[s.id] ?? p[s.id]
                              const state = p.health?.sources?.[s.id] ?? p.health?.[s.id]
                              if (!enabled || !state) return null
                              return (
                                <span
                                  key={s.id}
                                  className={`tag ${state === 'ready' || state === 'ok' ? 'ok' : 'warn'}`}
                                >
                                  {s.label}: {state}
                                </span>
                              )
                            })}
                          </div>
                        ) : null}
                      </>
                    )}
                  </td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <div className="row-actions">
                      {p.orphan ? (
                        <button
                          type="button"
                          className="sm danger"
                          disabled={Boolean(busyText)}
                          onClick={() => onRemoveProfile(p.name)}
                        >
                          清理
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="sm"
                            disabled={Boolean(busyText)}
                            onClick={() => onServiceAction(p.name, up ? 'restart' : 'start')}
                          >
                            {up ? '重启' : '启动'}
                          </button>
                          {(up || p.desired === 'running' || p.stopUnconfirmed) && (
                            <button
                              type="button"
                              className="sm"
                              disabled={Boolean(busyText)}
                              onClick={() => onServiceAction(p.name, 'stop')}
                            >
                              {p.stopUnconfirmed ? '重试停止' : '停止'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="sm"
                            disabled={Boolean(busyText)}
                            onClick={() => onNavigate(`#/p/${p.name}/panel`)}
                          >
                            面板
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>

        {!profiles.length ? (
          <div className="empty">
            <p className="muted" style={{ margin: '0 0 10px' }}>
              还没有 profile。每个 profile 是一套独立的部署：一个仓库、一个端口、一套工单。
            </p>
            <a className="btn primary" href="#/g/new">
              创建第一个 profile
            </a>
          </div>
        ) : null}
      </div>
    </>
  )
}
