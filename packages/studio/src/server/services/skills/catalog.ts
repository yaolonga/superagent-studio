import { statSync } from 'node:fs'
import { posix } from 'node:path'
import type {
  ExecutorKind,
  SkillDetail,
  SkillEnvField,
  SkillFileEntry,
  SkillMetaJson,
  SkillSummary,
} from '../../../shared/types.js'
import { listDir, readProject } from '../../infra/dsh-client.js'
import { PATHS, PROJECTS } from '../../infra/exec.js'
import {
  rtExists,
  rtListDir,
  rtMkdir,
  rtReadBuffer,
  rtReadJson,
  rtReadText,
  rtRemoveTree,
  rtWriteText,
  toHostPath,
} from '../../infra/runtime.js'
import { requireProfileExecutor } from '../local-agents/index.js'
import { writeProfileRuntimeEnv } from '../profile-env/runtime.js'
import { ENV_KEY_RE, parseEnvFieldType, validateAndNormalizeEnvValue } from '../profile-env/values.js'

const SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const TEXT_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.json',
  '.yml',
  '.yaml',
  '.sh',
  '.bash',
  '.py',
  '.js',
  '.ts',
  '.mjs',
  '.cjs',
  '.toml',
  '.ini',
  '.env',
  '.sql',
  '.dockerfile',
  '.xml',
  '.html',
  '.css',
])

export function assertValidSkillId(raw: string): string {
  const clean = String(raw ?? '').trim()
  if (!SKILL_ID_RE.test(clean)) {
    throw new Error('技能 ID 仅支持小写字母、数字、- 和 _，且必须以小写字母或数字开头（最多 64 位）')
  }
  return clean
}

export function executorSkillSubdir(executorType?: ExecutorKind | null): string {
  return requireProfileExecutor(executorType ?? 'dsh').skillDirectory
}

function unquoteYaml(raw: string): string {
  const s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1)
  }
  return s
}

export function parseSkillFrontmatter(skillMd: string): { name: string; description: string } {
  const text = skillMd.replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) throw new Error('SKILL.md 缺少标准 YAML frontmatter（必须以 --- 包裹）')
  const yamlBlock = match[1]
  let name = ''
  let description = ''
  const lines = yamlBlock.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!kv) continue
    const [, key, rest] = kv
    if (key === 'name') {
      name = unquoteYaml(rest)
    } else if (key === 'description') {
      const trimmed = rest.trim()
      if (trimmed === '|' || trimmed === '>') {
        const blockLines: string[] = []
        while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1].trim())) {
          i += 1
          blockLines.push(lines[i].replace(/^\s{2}/, ''))
        }
        description = blockLines.join(trimmed === '|' ? '\n' : ' ').trim()
      } else {
        description = unquoteYaml(trimmed)
      }
    }
  }
  if (!name) throw new Error('SKILL.md frontmatter 缺少 name 字段')
  assertValidSkillId(name)
  if (!description.trim()) throw new Error('SKILL.md frontmatter 缺少 description 字段')
  return { name, description: description.trim() }
}

export function rewriteFrontmatterName(skillMd: string, nextName: string): string {
  const text = skillMd.replace(/^\uFEFF/, '')
  const match = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(text)
  if (!match) return skillMd
  const lines = match[2].split(/\r?\n/).map((line) => {
    if (/^name\s*:/.test(line)) return `name: ${nextName}`
    return line
  })
  return `${match[1]}${lines.join('\n')}${match[3]}${text.slice(match[0].length)}`
}

export function validateSkillMetaJson(raw: unknown, fallbackId: string, fallbackDesc: string): SkillMetaJson {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('skill.json 必须是 JSON 对象')
  }
  const obj = raw as Record<string, unknown>
  const id = obj.id !== undefined ? assertValidSkillId(String(obj.id)) : fallbackId
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id
  const description =
    typeof obj.description === 'string' && obj.description.trim() ? obj.description.trim() : fallbackDesc
  const env: SkillEnvField[] = []
  if (obj.env !== undefined) {
    if (!Array.isArray(obj.env)) throw new Error('skill.json 中的 env 必须是数组')
    const seenKeys = new Set<string>()
    for (const item of obj.env) {
      if (!item || typeof item !== 'object') throw new Error('skill.json env 条目必须是对象')
      const entry = item as Record<string, unknown>
      const key = String(entry.key ?? '').trim()
      if (!ENV_KEY_RE.test(key)) throw new Error(`skill.json 中环境变量名不合法：${key || '(空)'}`)
      if (seenKeys.has(key)) throw new Error(`skill.json 中存在重复的环境变量 key：${key}`)
      seenKeys.add(key)
      const type = parseEnvFieldType(entry.type, key)
      const hasDefault =
        entry.defaultValue !== undefined && entry.defaultValue !== null && String(entry.defaultValue) !== ''
      const defaultValue = hasDefault
        ? validateAndNormalizeEnvValue({ key, type }, entry.defaultValue, 'skill.json 默认值')
        : undefined
      env.push({
        key,
        label: String(entry.label ?? key).trim() || key,
        type,
        ...(entry.placeholder ? { placeholder: String(entry.placeholder) } : {}),
        ...(entry.required !== undefined ? { required: Boolean(entry.required) } : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      })
    }
  }
  return { id, name, description, env }
}

export function listProfileNames(): string[] {
  return listDir(PROJECTS)
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
}

function buildUsageMap(): Map<string, string[]> {
  const usage = new Map<string, string[]>()
  for (const profileName of listProfileNames()) {
    const project = readProject(profileName)
    for (const skillId of project.skills ?? []) {
      const arr = usage.get(skillId) ?? []
      if (!arr.includes(profileName)) arr.push(profileName)
      usage.set(skillId, arr)
    }
  }
  return usage
}

function isTextFile(relPath: string): boolean {
  const lower = relPath.toLowerCase()
  const dot = lower.lastIndexOf('.')
  if (dot >= 0 && TEXT_EXTENSIONS.has(lower.slice(dot))) return true
  const base = posix.basename(lower)
  return base === 'dockerfile' || base === 'makefile' || lower.startsWith('scripts/')
}

function collectRuntimeTree(dir: string, prefix = ''): { files: SkillFileEntry[]; dirs: string[] } {
  const files: SkillFileEntry[] = []
  const dirs: string[] = []
  for (const entry of rtListDir(dir)) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = posix.join(dir, entry.name)
    if (entry.isDirectory()) {
      dirs.push(rel)
      const sub = collectRuntimeTree(full, rel)
      dirs.push(...sub.dirs)
      files.push(...sub.files)
    } else if (entry.isFile()) {
      let size = 0
      try {
        size = rtReadBuffer(full).length
      } catch {
        size = 0
      }
      files.push({
        path: rel,
        size,
        executable: rel.startsWith('scripts/'),
        isText: isTextFile(rel),
      })
    }
  }
  return {
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
    dirs: dirs.sort((a, b) => a.localeCompare(b)),
  }
}

function collectRuntimeFiles(dir: string, prefix = ''): SkillFileEntry[] {
  return collectRuntimeTree(dir, prefix).files
}

function readSkillSummary(skillId: string, usedBy: string[]): SkillSummary | null {
  const dir = posix.join(PATHS.skillsDir, skillId)
  const mdPath = posix.join(dir, 'SKILL.md')
  if (!rtExists(mdPath)) return null
  const skillMd = rtReadText(mdPath)
  let name = skillId
  let description = ''
  try {
    const parsed = parseSkillFrontmatter(skillMd)
    name = parsed.name
    description = parsed.description
  } catch {
    name = skillId
    description = 'SKILL.md 格式异常，请检查 YAML frontmatter'
  }
  const metaPath = posix.join(dir, 'skill.json')
  let env: SkillEnvField[] = []
  let displayName = name
  if (rtExists(metaPath)) {
    try {
      const meta = validateSkillMetaJson(rtReadJson(metaPath), skillId, description)
      displayName = meta.name || name
      description = meta.description || description
      env = meta.env ?? []
    } catch {
      /* keep fallback */
    }
  }
  const topEntries = rtListDir(dir)
  const hasDir = (sub: string) => topEntries.some((e) => e.isDirectory() && e.name === sub)
  const files = collectRuntimeFiles(dir)
  let updatedAt = new Date().toISOString()
  try {
    updatedAt = statSync(toHostPath(mdPath)).mtime.toISOString()
  } catch {
    /* ignore in bridged mode */
  }
  return {
    id: skillId,
    name: displayName,
    description,
    env,
    hasScripts: hasDir('scripts'),
    hasReferences: hasDir('references'),
    hasAssets: hasDir('assets'),
    fileCount: files.length,
    usedBy,
    updatedAt,
  }
}

export function listSkills(): SkillSummary[] {
  rtMkdir(PATHS.skillsDir)
  const usage = buildUsageMap()
  const items: SkillSummary[] = []
  for (const entry of rtListDir(PATHS.skillsDir)) {
    if (!entry.isDirectory()) continue
    const summary = readSkillSummary(entry.name, usage.get(entry.name) ?? [])
    if (summary) items.push(summary)
  }
  return items.sort((a, b) => a.id.localeCompare(b.id))
}

export function getSkillDetail(skillId: string): SkillDetail {
  const id = assertValidSkillId(skillId)
  const dir = posix.join(PATHS.skillsDir, id)
  if (!rtExists(posix.join(dir, 'SKILL.md'))) {
    throw new Error(`技能 ${id} 不存在`)
  }
  const usage = buildUsageMap()
  const summary = readSkillSummary(id, usage.get(id) ?? [])
  if (!summary) throw new Error(`技能 ${id} 无法读取`)
  const skillMd = rtReadText(posix.join(dir, 'SKILL.md'))
  const metaPath = posix.join(dir, 'skill.json')
  const skillJsonRaw = rtExists(metaPath) ? rtReadText(metaPath) : null
  const { files, dirs } = collectRuntimeTree(dir)
  return { ...summary, skillMd, skillJsonRaw, files, dirs }
}

function assertSafeSkillRelPath(relPath: string): string {
  const cleaned = String(relPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
  if (!cleaned || cleaned.includes('..') || cleaned.split('/').some((p) => !p || p === '.')) {
    throw new Error(`非法的技能文件路径：${relPath}`)
  }
  return cleaned
}

export function readSkillFile(skillId: string, relPath: string): { path: string; content: string } {
  const id = assertValidSkillId(skillId)
  const clean = assertSafeSkillRelPath(relPath)
  const full = posix.join(PATHS.skillsDir, id, clean)
  if (!rtExists(full)) throw new Error(`文件不存在：${clean}`)
  return { path: clean, content: rtReadText(full) }
}

export function saveSkillFile(skillId: string, relPath: string, content: string): { saved: string } {
  const id = assertValidSkillId(skillId)
  const clean = assertSafeSkillRelPath(relPath)
  const dir = posix.join(PATHS.skillsDir, id)
  if (!rtExists(dir)) throw new Error(`技能 ${id} 不存在`)
  if (clean === 'SKILL.md') {
    parseSkillFrontmatter(content)
  } else if (clean === 'skill.json') {
    const detail = getSkillDetail(id)
    validateSkillMetaJson(JSON.parse(content), id, detail.description)
  }
  const target = posix.join(dir, clean)
  const mode = clean.startsWith('scripts/') ? 0o755 : 0o644
  rtWriteText(target, content, mode)
  if (clean === 'skill.json') {
    for (const profileName of listProfileNames()) {
      const project = readProject(profileName)
      if (!(project.skills ?? []).includes(id)) continue
      writeProfileRuntimeEnv(profileName)
    }
  }
  return { saved: clean }
}

export function createSkillDir(skillId: string, dirRelPath: string): { created: string } {
  const id = assertValidSkillId(skillId)
  const clean = assertSafeSkillRelPath(dirRelPath)
  const dir = posix.join(PATHS.skillsDir, id)
  if (!rtExists(dir)) throw new Error(`技能 ${id} 不存在`)
  rtMkdir(posix.join(dir, clean))
  return { created: clean }
}

export async function deleteSkillEntry(skillId: string, relPath: string): Promise<{ deleted: string }> {
  const id = assertValidSkillId(skillId)
  const clean = assertSafeSkillRelPath(relPath)
  if (clean === 'SKILL.md') throw new Error('SKILL.md 为技能必需文件，不可删除')
  const target = posix.join(PATHS.skillsDir, id, clean)
  if (!rtExists(target)) throw new Error(`路径不存在：${clean}`)
  await rtRemoveTree(target)
  return { deleted: clean }
}

export function createSkillWithFiles(input: {
  id: string
  files: { path: string; content: string }[]
  dirs?: string[]
}): SkillDetail {
  const id = assertValidSkillId(input.id)
  const dir = posix.join(PATHS.skillsDir, id)
  if (rtExists(dir)) throw new Error(`技能 ID「${id}」已存在`)
  const files = Array.isArray(input.files) ? input.files : []
  const mdEntry = files.find((f) => assertSafeSkillRelPath(f.path) === 'SKILL.md')
  if (!mdEntry) throw new Error('新建技能必须包含 SKILL.md 文件')
  const fm = parseSkillFrontmatter(mdEntry.content)
  if (fm.name !== id) {
    throw new Error(`SKILL.md 中的 name (${fm.name}) 必须与技能 ID (${id}) 一致`)
  }
  const jsonEntry = files.find((f) => assertSafeSkillRelPath(f.path) === 'skill.json')
  if (jsonEntry) {
    validateSkillMetaJson(JSON.parse(jsonEntry.content), id, fm.description)
  }

  rtMkdir(dir)
  for (const d of input.dirs ?? []) {
    const cleanDir = assertSafeSkillRelPath(d)
    rtMkdir(posix.join(dir, cleanDir))
  }
  for (const f of files) {
    const cleanPath = assertSafeSkillRelPath(f.path)
    const mode = cleanPath.startsWith('scripts/') ? 0o755 : 0o644
    rtWriteText(posix.join(dir, cleanPath), String(f.content ?? ''), mode)
  }
  return getSkillDetail(id)
}

export function createSkillScaffold(input: {
  id: string
  name?: string
  description: string
  env?: SkillEnvField[]
  skillMdBody?: string
  withSampleScript?: boolean
}): SkillDetail {
  const id = assertValidSkillId(input.id)
  const description = String(input.description ?? '').trim()
  if (!description) throw new Error('技能描述 description 不能为空')
  const dir = posix.join(PATHS.skillsDir, id)
  if (rtExists(dir)) throw new Error(`技能 ID「${id}」已存在`)
  const meta = validateSkillMetaJson(
    {
      id,
      name: String(input.name ?? '').trim() || id,
      description,
      env: input.env ?? [],
    },
    id,
    description,
  )
  const body =
    String(input.skillMdBody ?? '').trim() ||
    `# ${meta.name}\n\n${description}\n\n## 执行步骤\n\n1. 根据工作区上下文检查当前仓库状态与依赖。\n2. 按需调用 \`scripts/\` 下的自动化脚本（如需环境变量，直接读取进程中注入的对应变量）。\n3. 验证执行结果并输出清晰摘要。`
  const skillMd = `---\nname: ${id}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`
  rtMkdir(dir)
  rtWriteText(posix.join(dir, 'SKILL.md'), skillMd, 0o644)
  rtWriteText(posix.join(dir, 'skill.json'), `${JSON.stringify(meta, null, 2)}\n`, 0o644)
  if (input.withSampleScript) {
    rtMkdir(posix.join(dir, 'scripts'))
    rtWriteText(
      posix.join(dir, 'scripts', 'run.sh'),
      `#!/usr/bin/env bash\nset -euo pipefail\n\necho "[${id}] running in $(pwd)"\n`,
      0o755,
    )
  }
  return getSkillDetail(id)
}
