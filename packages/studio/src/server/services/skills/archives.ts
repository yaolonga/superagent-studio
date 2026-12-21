import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import type { SkillDetail, SkillMetaJson, SkillUploadConflict } from '../../../shared/types.js'
import { PATHS } from '../../infra/exec.js'
import { rtExists, rtMkdir, rtRemoveTree, rtWriteBuffer, rtWriteText } from '../../infra/runtime.js'
import { extractArchive } from '../archive.js'
import {
  assertValidSkillId,
  getSkillDetail,
  listSkills,
  parseSkillFrontmatter,
  rewriteFrontmatterName,
  validateSkillMetaJson,
} from './catalog.js'

const MAX_SKILL_ARCHIVE_BYTES = 25 * 1024 * 1024
const MAX_SKILL_EXTRACT_BYTES = 50 * 1024 * 1024
const MAX_SKILL_FILES = 2000

function walkLocalDir(rootDir: string, prefix = ''): { rel: string; full: string }[] {
  const result: { rel: string; full: string }[] = []
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name === '__MACOSX' || entry.name === '.DS_Store') continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      result.push(...walkLocalDir(full, rel))
    } else if (entry.isFile()) {
      result.push({ rel, full })
    }
  }
  return result
}

function suggestRenameId(baseId: string, existingIds: Set<string>): string {
  for (let i = 2; i < 1000; i++) {
    const candidate = `${baseId.slice(0, 56)}-${i}`
    if (!existingIds.has(candidate)) return candidate
  }
  return `${baseId.slice(0, 50)}-${randomBytes(3).toString('hex')}`
}

export async function importSkillArchive(
  buffer: Buffer,
  filename: string,
  options: { conflictPolicy?: 'error' | 'overwrite' | 'rename'; newId?: string } = {},
): Promise<{ ok: true; skill: SkillDetail } | SkillUploadConflict> {
  if (!buffer?.length) throw new Error('上传文件为空')
  if (buffer.length > MAX_SKILL_ARCHIVE_BYTES) {
    throw new Error(`技能包超过大小限制（最大 ${Math.round(MAX_SKILL_ARCHIVE_BYTES / 1024 / 1024)}MB）`)
  }
  const lower = filename.toLowerCase()
  if (!lower.endsWith('.zip') && !lower.endsWith('.skill')) {
    throw new Error('仅支持上传 .zip 或 .skill 格式的技能包')
  }

  const stage = mkdtempSync(join(tmpdir(), 'dsh-skill-import-'))
  try {
    extractArchive(buffer, filename, stage, {
      maxEntries: MAX_SKILL_FILES,
      maxTotalBytes: MAX_SKILL_EXTRACT_BYTES,
    })

    // Detect root layout: direct SKILL.md or single top-level directory containing SKILL.md
    let skillRoot = stage
    if (!existsSync(join(stage, 'SKILL.md'))) {
      const topDirs = readdirSync(stage, { withFileTypes: true }).filter(
        (e) => e.isDirectory() && e.name !== '__MACOSX',
      )
      const topFiles = readdirSync(stage, { withFileTypes: true }).filter(
        (e) => e.isFile() && e.name !== '.DS_Store',
      )
      if (
        topDirs.length === 1 &&
        topFiles.length === 0 &&
        existsSync(join(stage, topDirs[0].name, 'SKILL.md'))
      ) {
        skillRoot = join(stage, topDirs[0].name)
      } else {
        throw new Error('技能包内未找到 SKILL.md（支持压缩包根目录或单层子目录内含 SKILL.md）')
      }
    }

    const rawMd = readFileSync(join(skillRoot, 'SKILL.md'), 'utf8')
    const fm = parseSkillFrontmatter(rawMd)
    const rawJsonPath = join(skillRoot, 'skill.json')
    let parsedMeta: SkillMetaJson | null = null
    if (existsSync(rawJsonPath)) {
      let jsonObj: unknown
      try {
        jsonObj = JSON.parse(readFileSync(rawJsonPath, 'utf8'))
      } catch (err: any) {
        throw new Error(`skill.json 解析失败：${err?.message ?? err}`)
      }
      parsedMeta = validateSkillMetaJson(jsonObj, fm.name, fm.description)
    }

    const baseId = parsedMeta?.id ?? fm.name
    const policy = options.conflictPolicy ?? 'error'
    const existingSkills = listSkills()
    const existingIdSet = new Set(existingSkills.map((s) => s.id))
    let targetId = baseId

    if (policy === 'rename' && options.newId) {
      targetId = assertValidSkillId(options.newId)
    }

    const sameIdSkill = existingSkills.find((s) => s.id === targetId)
    const sameNameSkill = existingSkills.find(
      (s) => s.id !== targetId && s.name.toLowerCase() === (parsedMeta?.name ?? fm.name).toLowerCase(),
    )

    if ((sameIdSkill || sameNameSkill) && policy !== 'overwrite') {
      const conflictSkill = sameIdSkill ?? sameNameSkill!
      const reason = sameIdSkill ? 'id-exists' : 'name-exists'
      return {
        conflict: true,
        reason,
        existingId: conflictSkill.id,
        existingName: conflictSkill.name,
        suggestedRenameId: suggestRenameId(targetId, existingIdSet),
        usedBy: conflictSkill.usedBy,
        message:
          reason === 'id-exists'
            ? `统一技能库中已存在 ID 为「${conflictSkill.id}」的技能（当前被 ${conflictSkill.usedBy.length} 个 Profile 引用）`
            : `统一技能库中已有同名技能「${conflictSkill.name}」（ID: ${conflictSkill.id}，被 ${conflictSkill.usedBy.length} 个 Profile 引用）`,
      }
    }

    const targetDir = posix.join(PATHS.skillsDir, targetId)
    if (rtExists(targetDir)) {
      await rtRemoveTree(targetDir)
    }
    rtMkdir(targetDir)

    const files = walkLocalDir(skillRoot)
    for (const file of files) {
      const destFile = posix.join(targetDir, file.rel)
      if (file.rel === 'SKILL.md' && targetId !== fm.name) {
        rtWriteText(destFile, rewriteFrontmatterName(rawMd, targetId), 0o644)
      } else if (file.rel === 'skill.json' && parsedMeta && targetId !== parsedMeta.id) {
        rtWriteText(destFile, `${JSON.stringify({ ...parsedMeta, id: targetId }, null, 2)}\n`, 0o644)
      } else {
        const mode = file.rel.startsWith('scripts/') ? 0o755 : 0o644
        rtWriteBuffer(destFile, readFileSync(file.full), mode)
      }
    }

    const metaDest = posix.join(targetDir, 'skill.json')
    if (!rtExists(metaDest)) {
      const defaultMeta: SkillMetaJson = {
        id: targetId,
        name: fm.name === targetId ? targetId : fm.name,
        description: fm.description,
        env: [],
      }
      rtWriteText(metaDest, `${JSON.stringify(defaultMeta, null, 2)}\n`, 0o644)
    }

    return { ok: true, skill: getSkillDetail(targetId) }
  } finally {
    try {
      rmSync(stage, { recursive: true, force: true })
    } catch {
      /* best effort cleanup */
    }
  }
}
