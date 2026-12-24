export type ChangelogCategory = 'breaking' | 'feature' | 'improvement' | 'performance' | 'fix'

export interface ChangelogEntry {
  category: ChangelogCategory
  module: string
  text: string
  version?: string
}

export interface ParsedReleaseNotes {
  entries: ChangelogEntry[]
  compareUrl?: string
  hasOnlyCompareLink: boolean
}

export const CHANGELOG_CATEGORY_META: Record<ChangelogCategory, { label: string; order: number }> = {
  feature: { label: '新功能', order: 0 },
  improvement: { label: '改进', order: 1 },
  performance: { label: '性能改进', order: 2 },
  fix: { label: '错误修复', order: 3 },
  breaking: { label: '重要变更', order: 4 },
}

const HEADING_TO_CATEGORY = new Map<string, ChangelogCategory>([
  ['major changes', 'breaking'],
  ['破坏性变更', 'breaking'],
  ['重要变更', 'breaking'],
  ['minor changes', 'feature'],
  ['新功能', 'feature'],
  ['功能', 'feature'],
  ['新增', 'feature'],
  ['改进', 'improvement'],
  ['优化', 'improvement'],
  ['体验改进', 'improvement'],
  ['性能改进', 'performance'],
  ['性能优化', 'performance'],
  ['性能', 'performance'],
  ['错误修复', 'fix'],
  ['修复', 'fix'],
  ['bug fixes', 'fix'],
])

const PREFIX_TO_CATEGORY = new Map<string, ChangelogCategory>([
  ['重要变更', 'breaking'],
  ['破坏性变更', 'breaking'],
  ['breaking', 'breaking'],
  ['新功能', 'feature'],
  ['功能', 'feature'],
  ['新增', 'feature'],
  ['feat', 'feature'],
  ['feature', 'feature'],
  ['改进', 'improvement'],
  ['优化', 'improvement'],
  ['improve', 'improvement'],
  ['improvement', 'improvement'],
  ['refactor', 'improvement'],
  ['性能改进', 'performance'],
  ['性能优化', 'performance'],
  ['性能', 'performance'],
  ['perf', 'performance'],
  ['错误修复', 'fix'],
  ['修复', 'fix'],
  ['bugfix', 'fix'],
  ['fix', 'fix'],
])

function stripCommitPrefix(raw: string): string {
  // 去掉 Changesets 默认拼接的短 commit 哈希前缀（如 "e3ee839: "、"e195c1b、79ed583: "）
  return raw
    .replace(/^[0-9a-f]{7,12}(?:[、,\s]+[0-9a-f]{7,12})*\s*[:：]\s*/i, '')
    .trim()
}

function inferCategory(section: ChangelogCategory | 'patch', text: string): ChangelogCategory {
  if (section !== 'patch') return section
  if (/^(?:修复|修正|解决|fix\b)/i.test(text)) return 'fix'
  if (/(?:性能|提速|减少.*轮询|缓存|延迟|perf\b)/i.test(text)) return 'performance'
  return 'improvement'
}

export function parseReleaseNotes(rawBody: string, version?: string): ParsedReleaseNotes {
  const lines = String(rawBody ?? '').split(/\r?\n/)
  const entries: ChangelogEntry[] = []
  let compareUrl: string | undefined
  let currentSection: ChangelogCategory | 'patch' = 'patch'
  let currentModule = ''

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue

    const compareMatch = /^(?:\*\*)?Full Changelog(?:\*\*)?\s*[:：]\s*(https?:\/\/\S+)/i.exec(trimmed)
    if (compareMatch) {
      compareUrl = compareMatch[1]
      continue
    }

    if (/^https?:\/\/\S+$/.test(trimmed)) {
      compareUrl = compareUrl ?? trimmed
      continue
    }

    const h3 = /^###\s+(.+)$/.exec(trimmed)
    if (h3) {
      const heading = h3[1]!.trim()
      const mapped = HEADING_TO_CATEGORY.get(heading.toLowerCase())
      if (mapped) {
        currentSection = mapped
        currentModule = ''
      } else if (heading.toLowerCase() === 'patch changes') {
        currentSection = 'patch'
        currentModule = ''
      } else if (/^what's changed$/i.test(heading)) {
        currentSection = 'patch'
        currentModule = ''
      }
      continue
    }

    const h4 = /^####\s+(.+)$/.exec(trimmed)
    if (h4) {
      currentModule = h4[1]!.trim()
      continue
    }

    const bullet = /^[-*]\s+(.+)$/.exec(trimmed)
    if (!bullet) continue
    let text = stripCommitPrefix(bullet[1]!.trim())
    if (!text) continue

    // 兼容 "Updated dependencies [...]" 自动行，简化成易读描述
    if (/^updated dependencies\b/i.test(text)) {
      continue
    }

    let category: ChangelogCategory | undefined
    let moduleName = currentModule

    // 支持 "[新功能][模型] xxx" 或 "[修复] xxx"
    const bracketPair = /^\[([^\]]+)\]\s*(?:\[([^\]]+)\])?\s*(.+)$/.exec(text)
    if (bracketPair) {
      const mapped = PREFIX_TO_CATEGORY.get(bracketPair[1]!.trim().toLowerCase())
      if (mapped) {
        category = mapped
        if (bracketPair[2]) moduleName = bracketPair[2]!.trim()
        text = bracketPair[3]!.trim()
      }
    }

    // 支持 "feat(模型): xxx" / "fix: xxx"
    if (!category) {
      const conv = /^(feat|feature|fix|bugfix|perf|improve|improvement|refactor|breaking)(?:\(([^)]+)\))?\s*[:：]\s*(.+)$/i.exec(text)
      if (conv) {
        category = PREFIX_TO_CATEGORY.get(conv[1]!.toLowerCase())
        if (conv[2]) moduleName = conv[2].trim()
        text = conv[3]!.trim()
      }
    }

    if (!category) category = inferCategory(currentSection, text)
    if (!moduleName) moduleName = inferModule(text)

    entries.push({ category, module: moduleName, text, ...(version ? { version } : {}) })
  }

  return {
    entries,
    ...(compareUrl ? { compareUrl } : {}),
    hasOnlyCompareLink: entries.length === 0 && Boolean(compareUrl),
  }
}

function inferModule(text: string): string {
  if (/(?:AgentHost|节点|执行器|Hub)/i.test(text)) return '执行器'
  if (/(?:模型|Provider|提供商)/i.test(text)) return '模型'
  if (/(?:端口转发|服务器配置)/i.test(text)) return '服务器'
  if (/(?:插件|技能|MCP|模板)/i.test(text)) return '资源'
  if (/(?:侧边栏|标签页|帮助中心|面板|工作台|界面|样式)/i.test(text)) return '界面'
  if (/(?:更新|npm|CLI|发行)/i.test(text)) return '发布与更新'
  return '其他'
}

export function groupChangelogEntries(entries: ChangelogEntry[]) {
  const categoryMap = new Map<ChangelogCategory, Map<string, ChangelogEntry[]>>()
  for (const entry of entries) {
    let modMap = categoryMap.get(entry.category)
    if (!modMap) {
      modMap = new Map()
      categoryMap.set(entry.category, modMap)
    }
    const list = modMap.get(entry.module) ?? []
    list.push(entry)
    modMap.set(entry.module, list)
  }

  return [...categoryMap.entries()]
    .sort(([a], [b]) => CHANGELOG_CATEGORY_META[a].order - CHANGELOG_CATEGORY_META[b].order)
    .map(([category, modMap]) => ({
      category,
      label: CHANGELOG_CATEGORY_META[category].label,
      count: [...modMap.values()].reduce((sum, items) => sum + items.length, 0),
      modules: [...modMap.entries()].map(([module, items]) => ({ module, items })),
    }))
}
