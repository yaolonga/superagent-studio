/**
 * Cross-ticket devlog memory store, IDF-weighted tag recall, and per-session file-write recall gate.
 * Normalizes paths relative to the ticket worktree so memories carry across separate ticket worktrees.
 */
import type { DatabaseSync } from 'node:sqlite'
import path from 'node:path'

export interface DevlogEntry {
  slug: string
  at: string
  atMs: number
  ticketId?: string
  hook: string
  tags: string[]
  files: string[]
  summary: string
  lesson?: string
  amends?: string[]
}

export interface DevlogDecision {
  seq: number
  at: string
  decision: string
  reasoning: string
  contextSlug: string
  supersedes?: number
}

export interface DevlogInput {
  slug: string
  hook: string
  tags: string[]
  files?: string[]
  summary: string
  lesson?: string
  ticketId?: string
}

const STOP_TAGS = new Set([
  'devlog', 'fix', 'bug', 'test', 'testing', 'tests', 'vitest', 'ts', 'typescript', 'js', 'javascript',
  'node', 'nodejs', 'json', 'yaml', 'md', 'markdown', 'docs', 'git', 'bash', 'shell', 'pnpm', 'npm', 'api', 'cli',
])
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+){1,9}$/

/** Normalizes a file path relative to `worktreeDir` (when provided and inside it) using forward slashes. */
export function normalizeDevlogPath(file: string, worktreeDir?: string, P: typeof path = path): string {
  const trimmed = file.trim()
  if (!trimmed) return ''
  const resolved = worktreeDir ? P.resolve(worktreeDir, trimmed) : trimmed
  const rel = worktreeDir ? P.relative(worktreeDir, resolved) : trimmed
  const candidate = worktreeDir && rel && !rel.startsWith('..') && !P.isAbsolute(rel) ? rel : trimmed
  return candidate.replace(/\\/g, '/').replace(/^\.\//, '')
}

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase()
}

function tagIdf(docs: { tags: string[]; atMs: number }[]): Map<string, number> {
  const n = docs.length
  const df = new Map<string, number>()
  for (const doc of docs) {
    for (const tag of new Set(doc.tags.map(normalizeTag))) {
      if (!tag || STOP_TAGS.has(tag) || /^\d+$/.test(tag)) continue
      df.set(tag, (df.get(tag) ?? 0) + 1)
    }
  }
  const idf = new Map<string, number>()
  for (const [tag, count] of df) {
    if (n >= 20 && count / n > 0.15) continue
    idf.set(tag, Math.log((n + 1) / count))
  }
  return idf
}

/** Formats a list of devlog entries into a compact text block for model prompts or recall notices. */
export function formatDevlogPriors(entries: readonly DevlogEntry[]): string {
  return entries.map(entry => {
    const parts = [`- [${entry.slug}] ${entry.hook} (${entry.at.slice(0, 10)})`]
    if (entry.summary) parts.push(`  Summary: ${entry.summary}`)
    if (entry.lesson) parts.push(`  Lesson: ${entry.lesson}`)
    return parts.join('\n')
  }).join('\n')
}

/**
 * Tracks which devlog priors a session has already seen for a given file path so the first write/edit
 * surfaces prior context once and subsequent writes proceed uninterrupted unless new entries appear.
 */
export class FilePushGate {
  private readonly seen = new Map<string, string>()
  constructor(private readonly lookup: (file: string) => DevlogEntry[]) {}

  decide(sessionId: string, files: readonly string[]): { files: string[]; priors: DevlogEntry[] } | undefined {
    const hitFiles: string[] = []
    const priors = new Map<string, DevlogEntry>()
    for (const file of files) {
      if (!file) continue
      const found = this.lookup(file)
      if (!found.length) continue
      const sig = found.map(p => p.slug).sort().join('|')
      const key = `${sessionId}\u0000${file}`
      if (this.seen.get(key) === sig) continue
      this.seen.set(key, sig)
      hitFiles.push(file)
      for (const entry of found) priors.set(entry.slug, entry)
    }
    return hitFiles.length ? { files: hitFiles, priors: [...priors.values()] } : undefined
  }
}

/** SQLite-backed cross-ticket devlog store. */
export class DevlogStore {
  constructor(private readonly db: DatabaseSync, private readonly now: () => string = () => new Date().toISOString()) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS devlog (
        slug TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        ticket_id TEXT,
        hook TEXT NOT NULL,
        tags TEXT NOT NULL,
        files TEXT NOT NULL,
        summary TEXT NOT NULL,
        lesson TEXT
      );
      CREATE TABLE IF NOT EXISTS devlog_tags (
        slug TEXT NOT NULL,
        tag TEXT NOT NULL,
        PRIMARY KEY (slug, tag)
      );
      CREATE INDEX IF NOT EXISTS devlog_tags_tag ON devlog_tags(tag);
      CREATE TABLE IF NOT EXISTS devlog_files (
        slug TEXT NOT NULL,
        path TEXT NOT NULL,
        PRIMARY KEY (slug, path)
      );
      CREATE INDEX IF NOT EXISTS devlog_files_path ON devlog_files(path);
      CREATE TABLE IF NOT EXISTS devlog_amends (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT NOT NULL,
        at TEXT NOT NULL,
        line TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devlog_decisions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        decision TEXT NOT NULL,
        reasoning TEXT NOT NULL,
        context_slug TEXT NOT NULL,
        supersedes INTEGER
      );
    `)
  }

  add(input: DevlogInput, worktreeDir?: string): DevlogEntry {
    const slug = input.slug.trim().toLowerCase()
    if (!SLUG_RE.test(slug)) throw new Error('slug must be 2-10 lowercase kebab-case words (e.g. fix-auth-retry)')
    const hook = input.hook.trim()
    const summary = input.summary.trim()
    if (!hook || !summary) throw new Error('hook and summary are required')
    const tags = [...new Set(input.tags.map(normalizeTag).filter(Boolean))]
    if (!tags.length) throw new Error('at least one tag is required')
    const files = [...new Set((input.files ?? []).map(f => normalizeDevlogPath(f, worktreeDir)).filter(Boolean))]
    const lesson = input.lesson?.trim() || undefined
    const at = this.now()
    const atMs = Date.parse(at) || Date.now()

    this.db.prepare(`
      INSERT INTO devlog (slug, at, at_ms, ticket_id, hook, tags, files, summary, lesson)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET
        at = excluded.at, at_ms = excluded.at_ms, ticket_id = COALESCE(excluded.ticket_id, devlog.ticket_id),
        hook = excluded.hook, tags = excluded.tags, files = excluded.files, summary = excluded.summary,
        lesson = COALESCE(excluded.lesson, devlog.lesson)
    `).run(slug, at, atMs, input.ticketId ?? null, hook, JSON.stringify(tags), JSON.stringify(files), summary, lesson ?? null)

    this.db.prepare('DELETE FROM devlog_tags WHERE slug = ?').run(slug)
    const insertTag = this.db.prepare('INSERT OR IGNORE INTO devlog_tags (slug, tag) VALUES (?, ?)')
    for (const tag of tags) insertTag.run(slug, tag)

    this.db.prepare('DELETE FROM devlog_files WHERE slug = ?').run(slug)
    const insertFile = this.db.prepare('INSERT OR IGNORE INTO devlog_files (slug, path) VALUES (?, ?)')
    for (const file of files) insertFile.run(slug, file)

    return { slug, at, atMs, ...(input.ticketId ? { ticketId: input.ticketId } : {}), hook, tags, files, summary, ...(lesson ? { lesson } : {}) }
  }

  /** Recalls devlog entries matching `files` or `term` (IDF-weighted tag & text match), newest/highest-score first. */
  recall({ term, files, limit = 5 }: { term?: string; files?: readonly string[]; limit?: number }, worktreeDir?: string): DevlogEntry[] {
    const matched = new Map<string, { entry: DevlogEntry; score: number }>()
    const normalizedFiles = (files ?? []).map(f => normalizeDevlogPath(f, worktreeDir)).filter(Boolean)

    if (normalizedFiles.length) {
      const stmt = this.db.prepare(`
        SELECT d.* FROM devlog d
        JOIN devlog_files f ON d.slug = f.slug
        WHERE f.path = ?
        ORDER BY d.at_ms DESC
        LIMIT ?
      `)
      for (const file of normalizedFiles) {
        for (const row of stmt.all(file, limit) as Record<string, unknown>[]) {
          const entry = rowToEntry(row)
          matched.set(entry.slug, { entry, score: (matched.get(entry.slug)?.score ?? 0) + 10 })
        }
      }
    }

    const terms = (term ?? '').toLowerCase().split(/[\s,;/]+/).map(t => t.trim()).filter(t => t.length >= 2 && !STOP_TAGS.has(t))
    if (terms.length) {
      const all = (this.db.prepare('SELECT * FROM devlog ORDER BY at_ms DESC').all() as Record<string, unknown>[]).map(rowToEntry)
      const idf = tagIdf(all)
      for (const entry of all) {
        let score = 0
        const hay = `${entry.hook} ${entry.summary} ${entry.lesson ?? ''}`.toLowerCase()
        for (const token of terms) {
          for (const tag of entry.tags) {
            if (tag === token || tag.includes(token)) score += idf.get(tag) ?? 1
          }
          if (hay.includes(token)) score += 0.5
        }
        if (score > 0) matched.set(entry.slug, { entry, score: (matched.get(entry.slug)?.score ?? 0) + score })
      }
    }

    return [...matched.values()]
      .sort((a, b) => b.score - a.score || b.entry.atMs - a.entry.atMs)
      .slice(0, limit)
      .map(item => this.withAmends(item.entry))
  }

  /** Appends a follow-up note to an existing devlog entry. */
  amend(slugInput: string, lineInput: string): { slug: string; at: string; line: string } {
    const slug = slugInput.trim().toLowerCase()
    const line = lineInput.trim()
    if (!line) throw new Error('amend line is required')
    const exists = this.db.prepare('SELECT 1 FROM devlog WHERE slug = ?').get(slug)
    if (!exists) throw new Error(`Unknown devlog slug: ${slug}`)
    const at = this.now()
    this.db.prepare('INSERT INTO devlog_amends (slug, at, line) VALUES (?, ?, ?)').run(slug, at, line)
    return { slug, at, line }
  }

  /** Records an append-only architecture/convention decision linked to a devlog `contextSlug`. */
  addDecision(input: { decision: string; reasoning: string; contextSlug: string; supersedes?: number }): DevlogDecision {
    const decision = input.decision.trim()
    const reasoning = input.reasoning.trim()
    const contextSlug = input.contextSlug.trim().toLowerCase()
    if (!decision || !reasoning) throw new Error('decision and reasoning are required')
    if (!this.db.prepare('SELECT 1 FROM devlog WHERE slug = ?').get(contextSlug)) {
      throw new Error(`Unknown devlog context_slug: ${contextSlug}`)
    }
    if (input.supersedes !== undefined) {
      if (!this.db.prepare('SELECT 1 FROM devlog_decisions WHERE seq = ?').get(input.supersedes)) {
        throw new Error(`Unknown superseded decision seq: ${input.supersedes}`)
      }
    }
    const at = this.now()
    const res = this.db.prepare(
      'INSERT INTO devlog_decisions (at, decision, reasoning, context_slug, supersedes) VALUES (?, ?, ?, ?, ?)',
    ).run(at, decision, reasoning, contextSlug, input.supersedes ?? null)
    return {
      seq: Number(res.lastInsertRowid),
      at,
      decision,
      reasoning,
      contextSlug,
      ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
    }
  }

  /** Lists active (non-superseded) decisions, newest first. */
  activeDecisions(limit = 10): DevlogDecision[] {
    const rows = this.db.prepare(`
      SELECT * FROM devlog_decisions
      WHERE seq NOT IN (SELECT supersedes FROM devlog_decisions WHERE supersedes IS NOT NULL)
      ORDER BY seq DESC
      LIMIT ?
    `).all(limit) as Record<string, unknown>[]
    return rows.map(row => ({
      seq: Number(row.seq),
      at: String(row.at),
      decision: String(row.decision),
      reasoning: String(row.reasoning),
      contextSlug: String(row.context_slug),
      ...(row.supersedes !== null && row.supersedes !== undefined ? { supersedes: Number(row.supersedes) } : {}),
    }))
  }

  private withAmends(entry: DevlogEntry): DevlogEntry {
    const rows = this.db.prepare('SELECT line FROM devlog_amends WHERE slug = ? ORDER BY seq ASC').all(entry.slug) as { line: string }[]
    return rows.length ? { ...entry, amends: rows.map(r => r.line) } : entry
  }
}

function rowToEntry(row: Record<string, unknown>): DevlogEntry {
  return {
    slug: String(row.slug),
    at: String(row.at),
    atMs: Number(row.at_ms),
    ...(row.ticket_id ? { ticketId: String(row.ticket_id) } : {}),
    hook: String(row.hook),
    tags: JSON.parse(String(row.tags)) as string[],
    files: JSON.parse(String(row.files)) as string[],
    summary: String(row.summary),
    ...(row.lesson ? { lesson: String(row.lesson) } : {}),
  }
}
