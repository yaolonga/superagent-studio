import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const CATEGORY_ORDER = ['feature', 'improvement', 'performance', 'fix', 'breaking']
const CATEGORY_LABELS = {
  breaking: '重要变更',
  feature: '新功能',
  improvement: '改进',
  performance: '性能改进',
  fix: '错误修复',
}

const HEADING_MAP = new Map([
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

const PREFIX_MAP = new Map([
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

function stripCommitPrefix(raw) {
  return raw.replace(/^[0-9a-f]{7,12}(?:[、,\s]+[0-9a-f]{7,12})*\s*[:：]\s*/i, '').trim()
}

function inferCategory(section, text) {
  if (section !== 'patch') return section
  if (/^(?:修复|修正|解决|fix\b)/i.test(text)) return 'fix'
  if (/(?:性能|提速|减少.*轮询|缓存|延迟|perf\b)/i.test(text)) return 'performance'
  return 'improvement'
}

export function extractReleaseNotes(changelog, version) {
  const lines = changelog.split(/\r?\n/)
  const index = lines.findIndex((line) => line.trim() === `## ${version}`)
  if (index < 0) throw new Error(`packages/studio/CHANGELOG.md 中找不到版本 ${version}`)
  let end = index + 1
  while (end < lines.length && !/^## \d+\.\d+\.\d+[^\r\n]*$/.test(lines[end])) end++
  const notes = lines.slice(index + 1, end).join('\n').trim()
  if (!notes) throw new Error(`Studio ${version} 的 Changesets 更新说明为空`)
  return notes
}

/** 将 Changesets 默认的 Major/Minor/Patch 英文段转换为按类型与模块分组的中文更新说明。 */
export function formatReleaseNotes(sectionBody) {
  const grouped = new Map()
  let section = 'patch'
  let currentModule = ''

  for (const rawLine of String(sectionBody ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const h3 = /^###\s+(.+)$/.exec(trimmed)
    if (h3) {
      const key = h3[1].trim().toLowerCase()
      section = HEADING_MAP.get(key) ?? (key === 'patch changes' ? 'patch' : 'patch')
      currentModule = ''
      continue
    }
    const h4 = /^####\s+(.+)$/.exec(trimmed)
    if (h4) {
      currentModule = h4[1].trim()
      continue
    }
    const bullet = /^[-*]\s+(.+)$/.exec(trimmed)
    if (!bullet) continue
    let text = stripCommitPrefix(bullet[1].trim())
    if (!text || /^updated dependencies\b/i.test(text)) continue

    let category
    let moduleName = currentModule
    const bracket = /^\[([^\]]+)\]\s*(?:\[([^\]]+)\])?\s*(.+)$/.exec(text)
    if (bracket) {
      const mapped = PREFIX_MAP.get(bracket[1].trim().toLowerCase())
      if (mapped) {
        category = mapped
        if (bracket[2]) moduleName = bracket[2].trim()
        text = bracket[3].trim()
      }
    }
    if (!category) {
      const conv = /^(feat|feature|fix|bugfix|perf|improve|improvement|refactor|breaking)(?:\(([^)]+)\))?\s*[:：]\s*(.+)$/i.exec(text)
      if (conv) {
        category = PREFIX_MAP.get(conv[1].toLowerCase())
        if (conv[2]) moduleName = conv[2].trim()
        text = conv[3].trim()
      }
    }
    if (!category) category = inferCategory(section, text)

    if (!grouped.has(category)) grouped.set(category, new Map())
    const modMap = grouped.get(category)
    const modKey = moduleName || ''
    if (!modMap.has(modKey)) modMap.set(modKey, [])
    modMap.get(modKey).push(text)
  }

  if (!grouped.size) return String(sectionBody ?? '').trim()

  const out = []
  for (const cat of CATEGORY_ORDER) {
    const modMap = grouped.get(cat)
    if (!modMap) continue
    out.push(`### ${CATEGORY_LABELS[cat]}`)
    for (const [mod, items] of modMap.entries()) {
      if (mod) out.push(`#### ${mod}`)
      for (const item of items) out.push(`- ${item}`)
    }
  }
  return out.join('\n\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [version, output] = process.argv.slice(2)
  if (!version || !output) throw new Error('用法：node release-notes.mjs <version> <output-file>')
  const changelog = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
  const formatted = formatReleaseNotes(extractReleaseNotes(changelog, version))
  await writeFile(output, `${formatted}\n`, 'utf8')
}
