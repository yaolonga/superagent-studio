/** Lightweight parser for the Markdown subset used in reports and questions, plus plain-text URL linkification; never interprets raw HTML. */

export type Inline = { kind: 'text' | 'bold' | 'code'; text: string } | { kind: 'link'; text: string; url: string }
export type Block =
  | { kind: 'heading' | 'paragraph'; text: string }
  | { kind: 'hr' }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'table'; headers: string[]; rows: string[][] }

function parseTableRow(line: string): string[] | null {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return null
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  const cells = stripped.split('|').map(cell => cell.trim())
  return cells.length >= 2 ? cells : null
}

function isTableSeparator(line: string, columnCount: number): boolean {
  const cells = parseTableRow(line)
  if (!cells || cells.length !== columnCount) return false
  return cells.every(cell => /^:?-{3,}:?$/.test(cell))
}

export function shortUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname.length > 24 ? `${parsed.pathname.slice(0, 24)}…` : parsed.pathname
    return `${parsed.host}${path === '/' ? '' : path}`
  } catch (error) { void error /* Not a URL after all; show it as written. */; return url }
}
/** Splits plain text into text and bare-URL link nodes, excluding trailing sentence punctuation from URLs. */
export function linkify(text: string): Inline[] {
  return text.split(/(https?:\/\/[^\s)，。]*[^\s)，。.,;:!?'"])/).filter(Boolean).map((part): Inline => /^https?:\/\//.test(part)
    ? { kind: 'link', text: shortUrl(part), url: part } : { kind: 'text', text: part })
}
export function inlines(text: string): Inline[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/).flatMap((part): Inline[] => {
    if (/^\*\*[^*]+\*\*$/.test(part)) return [{ kind: 'bold', text: part.slice(2, -2) }]
    if (/^`[^`]+`$/.test(part)) return [{ kind: 'code', text: part.slice(1, -1) }]
    const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(part)
    return link ? [{ kind: 'link', text: link[1]!, url: link[2]! }] : linkify(part)
  })
}
export function markdownBlocks(text: string): Block[] {
  const blocks: Block[] = []
  const lines = text.split('\n')
  let list: Extract<Block, { kind: 'list' }> | undefined
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const headers = parseTableRow(line)
    if (headers && index + 1 < lines.length && isTableSeparator(lines[index + 1]!, headers.length)) {
      list = undefined
      const rows: string[][] = []
      index += 2
      while (index < lines.length) {
        const row = parseTableRow(lines[index]!)
        if (!row) break
        while (row.length < headers.length) row.push('')
        rows.push(row.slice(0, headers.length))
        index++
      }
      index--
      blocks.push({ kind: 'table', headers, rows })
      continue
    }
    const item = /^\s*[-*]\s+(.*)$/.exec(line) ?? /^\s*\d+[.)]\s+(.*)$/.exec(line)
    if (item) {
      const ordered = !/^\s*[-*]/.test(line)
      if (!list || list.ordered !== ordered) blocks.push(list = { kind: 'list', ordered, items: [] })
      list.items.push(item[1]!)
      continue
    }
    list = undefined
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push({ kind: 'hr' })
      continue
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line)
    if (line.trim()) blocks.push(heading ? { kind: 'heading', text: heading[1]! } : { kind: 'paragraph', text: line })
  }
  return blocks
}
