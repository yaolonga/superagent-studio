import type { ScaffoldSummary } from '@shared/scaffolds'

interface Props {
  scaffold: Pick<ScaffoldSummary, 'id' | 'name' | 'tags' | 'cover'>
  compact?: boolean
}

type CoverKind = 'desktop' | 'web' | 'service' | 'generic'

function detectCoverKind(tags: readonly string[], id: string): CoverKind {
  const hay = new Set([...tags.map((t) => t.toLowerCase()), ...id.toLowerCase().split(/[-_]+/)])
  if (hay.has('tauri') || hay.has('desktop') || hay.has('electron') || hay.has('rust')) return 'desktop'
  if (hay.has('web') || hay.has('fullstack') || hay.has('react') || hay.has('vue') || hay.has('next')) return 'web'
  if (hay.has('cli') || hay.has('api') || hay.has('go') || hay.has('python') || hay.has('server')) return 'service'
  return 'generic'
}

/**
 * 开发模板封面图：
 * 1. 若模板目录包含 cover.png/jpg/webp（或 manifest.cover 声明），直接渲染真实封面；
 * 2. 否则按技术栈绘制克制的应用外壳预览图（桌面客户端 / Web 浏览器 / 服务端终端 / 通用骨架）。
 */
export function ScaffoldCover({ scaffold, compact = false }: Props) {
  if (scaffold.cover) {
    return (
      <div className={`sc-cover sc-cover-img ${compact ? 'is-compact' : ''}`}>
        <img
          src={`/api/scaffolds/${encodeURIComponent(scaffold.id)}/cover`}
          alt={`${scaffold.name} 封面`}
          loading="lazy"
        />
      </div>
    )
  }

  const kind = detectCoverKind(scaffold.tags, scaffold.id)
  const primaryBadge = scaffold.tags.slice(0, 2).map((t) => t.toUpperCase()).join(' · ') || 'STARTER'

  return (
    <div className={`sc-cover sc-cover-${kind} ${compact ? 'is-compact' : ''}`} aria-hidden="true">
      {kind === 'desktop' ? (
        <div className="sc-mock-window">
          <div className="sc-mock-bar">
            <span className="sc-dots"><i /><i /><i /></span>
            <span className="sc-mock-title">{scaffold.name}</span>
          </div>
          <div className="sc-mock-desktop-body">
            <div className="sc-mock-side">
              <span className="is-active" />
              <span />
              <span />
              <span className="sc-mock-side-foot" />
            </div>
            <div className="sc-mock-main">
              <div className="sc-mock-row">
                <div className="sc-mock-card is-accent" />
                <div className="sc-mock-card" />
              </div>
              <div className="sc-mock-lines">
                <span />
                <span className="short" />
              </div>
              <div className="sc-mock-chip">invoke(&quot;ping&quot;) → pong</div>
            </div>
          </div>
        </div>
      ) : kind === 'web' ? (
        <div className="sc-mock-window">
          <div className="sc-mock-bar">
            <span className="sc-dots"><i /><i /><i /></span>
            <span className="sc-mock-url">
              <em />
              localhost:5173/api/health
            </span>
          </div>
          <div className="sc-mock-web-body">
            <div className="sc-mock-kpis">
              <div className="sc-mock-kpi is-accent" />
              <div className="sc-mock-kpi" />
              <div className="sc-mock-kpi" />
            </div>
            <div className="sc-mock-split">
              <div className="sc-mock-panel">
                <span className="w-70" />
                <span className="w-45" />
                <span className="w-85" />
              </div>
              <div className="sc-mock-code">
                <code>&#123; &quot;ok&quot;: true &#125;</code>
                <span className="w-60" />
              </div>
            </div>
          </div>
        </div>
      ) : kind === 'service' ? (
        <div className="sc-mock-window is-dark">
          <div className="sc-mock-bar">
            <span className="sc-dots"><i /><i /><i /></span>
            <span className="sc-mock-title">{scaffold.id}</span>
          </div>
          <div className="sc-mock-term">
            <span>$ server start</span>
            <span className="is-ok">● ready · 200 OK</span>
            <span className="is-dim">routes mounted &amp; tested</span>
          </div>
        </div>
      ) : (
        <div className="sc-mock-window">
          <div className="sc-mock-bar">
            <span className="sc-dots"><i /><i /><i /></span>
            <span className="sc-mock-title">{scaffold.id}</span>
          </div>
          <div className="sc-mock-generic">
            <span className="w-50" />
            <span className="w-80" />
            <span className="w-65" />
          </div>
        </div>
      )}
      {!compact ? <span className="sc-cover-badge">{primaryBadge}</span> : null}
    </div>
  )
}
