import { Fragment, type ReactNode } from 'react'

function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const clean = text.replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(clean)
  if (!match) return { meta: {}, body: clean }
  const meta: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '')
  }
  return { meta, body: clean.slice(match[0].length) }
}

function renderInline(text: string, keyPrefix: string) {
  const tokens: (string | { type: 'code' | 'bold' | 'link'; text: string; href?: string })[] = []
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g
  let last = 0
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0
    if (idx > last) tokens.push(text.slice(last, idx))
    const raw = m[0]
    if (raw.startsWith('`')) {
      tokens.push({ type: 'code', text: raw.slice(1, -1) })
    } else if (raw.startsWith('**')) {
      tokens.push({ type: 'bold', text: raw.slice(2, -2) })
    } else {
      const lm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(raw)
      if (lm) tokens.push({ type: 'link', text: lm[1], href: lm[2] })
      else tokens.push(raw)
    }
    last = idx + raw.length
  }
  if (last < text.length) tokens.push(text.slice(last))

  return tokens.map((tok, i) => {
    const key = `${keyPrefix}-${i}`
    if (typeof tok === 'string') return <Fragment key={key}>{tok}</Fragment>
    if (tok.type === 'code') return <code key={key}>{tok.text}</code>
    if (tok.type === 'bold') return <strong key={key}>{tok.text}</strong>
    const safeHref = tok.href && /^https?:\/\//i.test(tok.href) ? tok.href : undefined
    return safeHref ? (
      <a key={key} href={safeHref} target="_blank" rel="noopener noreferrer">
        {tok.text}
      </a>
    ) : (
      <span key={key}>{tok.text}</span>
    )
  })
}

export function MarkdownPreview({ content }: { content: string }) {
  const { meta, body } = parseFrontmatter(content)
  const lines = body.split(/\r?\n/)
  const blocks: ReactNode[] = []

  let i = 0
  let keyCounter = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i += 1
      continue
    }
    if (line.startsWith('```')) {
      const lang = line.slice(3).trim()
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !lines[i].startsWith('```')) {
        codeLines.push(lines[i])
        i += 1
      }
      i += 1
      blocks.push(
        <pre key={`b-${keyCounter++}`} data-lang={lang || undefined}>
          <code>{codeLines.join('\n')}</code>
        </pre>,
      )
      continue
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(line)
    if (h) {
      const level = h[1].length
      const k = `b-${keyCounter++}`
      if (level === 1) blocks.push(<h1 key={k}>{renderInline(h[2], k)}</h1>)
      else if (level === 2) blocks.push(<h2 key={k}>{renderInline(h[2], k)}</h2>)
      else blocks.push(<h3 key={k}>{renderInline(h[2], k)}</h3>)
      i += 1
      continue
    }
    if (line.startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i].startsWith('>')) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''))
        i += 1
      }
      const k = `b-${keyCounter++}`
      blocks.push(<blockquote key={k}>{renderInline(quoteLines.join(' '), k)}</blockquote>)
      continue
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ''))
        i += 1
      }
      const k = `b-${keyCounter++}`
      blocks.push(
        <ul key={k}>
          {items.map((it, idx) => (
            <li key={`${k}-ul-${it.slice(0, 12)}-${idx}`}>{renderInline(it, `${k}-${idx}`)}</li>
          ))}
        </ul>,
      )
      continue
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
        i += 1
      }
      const k = `b-${keyCounter++}`
      blocks.push(
        <ol key={k}>
          {items.map((it, idx) => (
            <li key={`${k}-ul-${it.slice(0, 12)}-${idx}`}>{renderInline(it, `${k}-${idx}`)}</li>
          ))}
        </ol>,
      )
      continue
    }
    const para: string[] = [line]
    i += 1
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].startsWith('#') &&
      !lines[i].startsWith('```') &&
      !lines[i].startsWith('>') &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      para.push(lines[i])
      i += 1
    }
    const k = `b-${keyCounter++}`
    blocks.push(<p key={k}>{renderInline(para.join(' '), k)}</p>)
  }

  return (
    <div className="md-preview">
      {Object.keys(meta).length > 0 ? (
        <div className="md-fm-box">
          {Object.entries(meta).map(([k, v]) => (
            <div key={k}>
              <b>{k}:</b> <span className="mono">{v}</span>
            </div>
          ))}
        </div>
      ) : null}
      {blocks.length ? blocks : <div className="muted">（正文为空）</div>}
    </div>
  )
}
