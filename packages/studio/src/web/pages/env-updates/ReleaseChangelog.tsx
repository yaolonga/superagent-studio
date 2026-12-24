import type { GitHubReleaseInfo } from '@shared/types'
import { Icon } from '../../components/Icons'
import { formatStudioVersion } from '../../studio-version'
import { groupChangelogEntries, parseReleaseNotes } from './changelog-parser'

function ReleaseNotesView({ release }: { release: GitHubReleaseInfo }) {
  const parsed = parseReleaseNotes(release.body, formatStudioVersion(release.tag))
  const groups = groupChangelogEntries(parsed.entries)

  if (!groups.length) {
    return (
      <div className="studio-changelog-empty">
        <span>
          {parsed.hasOnlyCompareLink
            ? '该版本未附带具体说明，可前往 GitHub 查看变更对比。'
            : '该版本未填写更新说明。'}
        </span>
        {parsed.compareUrl || release.url ? (
          <a className="btn sm" href={parsed.compareUrl || release.url} target="_blank" rel="noreferrer">
            <Icon name="external" size={13} />
            查看变更对比
          </a>
        ) : null}
      </div>
    )
  }

  return (
    <div className="studio-changelog-groups">
      {groups.map((group) => (
        <section key={group.category} className="studio-changelog-group">
          <div className="studio-changelog-group-head">
            <strong>{group.label}</strong>
            <span>{group.count}</span>
          </div>
          {group.modules.map((mod) => (
            <div key={mod.module} className="studio-changelog-module">
              {group.modules.length > 1 || mod.module !== '其他' ? <h4>{mod.module}</h4> : null}
              <ul>
                {mod.items.map((item, idx) => (
                  <li key={`${group.category}-${mod.module}-${idx}`}>{item.text}</li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      ))}
    </div>
  )
}

export function ReleaseChangelog({
  releases,
  defaultOpenLatest,
}: {
  releases: GitHubReleaseInfo[]
  defaultOpenLatest: boolean
}) {
  if (!releases.length) return null
  const [latest, ...history] = releases
  return (
    <div className="studio-changelog-list">
      <details open={defaultOpenLatest} className="studio-changelog-item">
        <summary>
          <span className="studio-changelog-title">最新更新日志：{latest.name || latest.tag}</span>
          {latest.prerelease ? <span className="tag">预发布</span> : null}
          {latest.publishedAt ? (
            <time dateTime={latest.publishedAt}>
              {new Date(latest.publishedAt).toLocaleString('zh-CN')}
            </time>
          ) : null}
        </summary>
        <div className="studio-changelog-body">
          <div className="row" style={{ marginBottom: 10 }}>
            <span className="muted mono" style={{ fontSize: 12 }}>
              {latest.tag}
            </span>
            <span style={{ flex: 1 }} />
            <a className="btn sm" href={latest.url} target="_blank" rel="noreferrer">
              <Icon name="external" size={13} />
              在 GitHub 查看
            </a>
          </div>
          <ReleaseNotesView release={latest} />
        </div>
      </details>
      {history.length ? (
        <details className="studio-changelog-item">
          <summary>
            <span className="studio-changelog-title">历史版本更新日志（其余 {history.length} 个版本）</span>
          </summary>
          <div className="studio-changelog-history">
            {history.map((rel) => (
              <details key={rel.tag} className="studio-changelog-history-item">
                <summary>
                  <span className="mono">{rel.tag}</span>
                  {rel.name && rel.name !== rel.tag ? <span> · {rel.name}</span> : null}
                  {rel.prerelease ? <span className="tag">预发布</span> : null}
                  {rel.publishedAt ? (
                    <time dateTime={rel.publishedAt}>
                      {new Date(rel.publishedAt).toLocaleString('zh-CN')}
                    </time>
                  ) : null}
                </summary>
                <div className="studio-changelog-body">
                  <div className="row" style={{ marginBottom: 8 }}>
                    <span style={{ flex: 1 }} />
                    <a className="btn sm" href={rel.url} target="_blank" rel="noreferrer">
                      <Icon name="external" size={13} />
                      在 GitHub 查看
                    </a>
                  </div>
                  <ReleaseNotesView release={rel} />
                </div>
              </details>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  )
}
