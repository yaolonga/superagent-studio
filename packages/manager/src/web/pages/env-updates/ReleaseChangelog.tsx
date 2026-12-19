import type { GitHubReleaseInfo } from '@shared/types'

export function ReleaseChangelog({
  releases,
  defaultOpenLatest,
  disabled = false,
  onInstallTag,
}: {
  releases: GitHubReleaseInfo[]
  defaultOpenLatest: boolean
  disabled?: boolean
  onInstallTag?: (tag: string) => void
}) {
  if (!releases.length) return null
  const [latest, ...history] = releases
  return (
    <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
      <details
        open={defaultOpenLatest}
        style={{
          border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.2))',
          borderRadius: 8,
          padding: '8px 12px',
        }}
      >
        <summary style={{ cursor: 'pointer', fontWeight: 500, userSelect: 'none' }}>
          最新更新日志：{latest.name || latest.tag}
          {latest.prerelease ? (
            <span className="tag" style={{ marginLeft: 6 }}>
              预发布
            </span>
          ) : null}
          {latest.publishedAt ? (
            <span className="muted" style={{ fontWeight: 400, fontSize: 12, marginLeft: 8 }}>
              {new Date(latest.publishedAt).toLocaleString('zh-CN')}
            </span>
          ) : null}
        </summary>
        <div style={{ marginTop: 8 }}>
          <div className="row" style={{ marginBottom: 6 }}>
            <span className="muted mono" style={{ fontSize: 12 }}>
              {latest.tag}
            </span>
            <span style={{ flex: 1 }} />
            <a className="btn sm" href={latest.url} target="_blank" rel="noreferrer">
              在 GitHub 查看
            </a>
          </div>
          <pre style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{latest.body || '该版本未填写更新说明'}</pre>
        </div>
      </details>
      {history.length ? (
        <details
          style={{
            border: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.2))',
            borderRadius: 8,
            padding: '8px 12px',
          }}
        >
          <summary style={{ cursor: 'pointer', fontWeight: 500, userSelect: 'none' }}>
            历史版本更新日志（其余 {history.length} 个版本）
          </summary>
          <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
            {history.map((rel) => (
              <details
                key={rel.tag}
                style={{
                  borderTop: '1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.16))',
                  paddingTop: 8,
                }}
              >
                <summary style={{ cursor: 'pointer', fontSize: 13, userSelect: 'none' }}>
                  <span className="mono">{rel.tag}</span>
                  {rel.name && rel.name !== rel.tag ? ` · ${rel.name}` : ''}
                  {rel.prerelease ? (
                    <span className="tag" style={{ marginLeft: 6 }}>
                      预发布
                    </span>
                  ) : null}
                  {rel.publishedAt ? (
                    <span className="muted" style={{ fontSize: 12, marginLeft: 8 }}>
                      {new Date(rel.publishedAt).toLocaleString('zh-CN')}
                    </span>
                  ) : null}
                </summary>
                <div style={{ marginTop: 8 }}>
                  <div className="row" style={{ marginBottom: 6 }}>
                    <span style={{ flex: 1 }} />
                    {onInstallTag ? (
                      <button
                        type="button"
                        className="sm"
                        disabled={disabled}
                        onClick={() => onInstallTag(rel.tag)}
                      >
                        切换到 {rel.tag}
                      </button>
                    ) : null}
                    <a className="btn sm" href={rel.url} target="_blank" rel="noreferrer">
                      在 GitHub 查看
                    </a>
                  </div>
                  <pre style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                    {rel.body || '该版本未填写更新说明'}
                  </pre>
                </div>
              </details>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  )
}
