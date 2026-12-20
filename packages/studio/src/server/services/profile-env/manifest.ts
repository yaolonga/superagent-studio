import { posix } from 'node:path'
import type { EnvFieldType, SkillEnvField } from '../../../shared/types.js'
import { PATHS } from '../../infra/exec.js'
import { rtExists, rtReadJson } from '../../infra/runtime.js'
import { ENV_KEY_RE, normalizeEnvFields, validateAndNormalizeEnvValue } from './values.js'

const RESERVED_SKILL_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_TERMINAL_PROMPT',
  'GIT_AUTHOR_NAME',
  'GIT_COMMITTER_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_EMAIL',
])

export function isReservedSkillEnvKey(key: string): boolean {
  return RESERVED_SKILL_ENV_KEYS.has(key) || key.startsWith('DSH_')
}

export interface SkillEnvManifestEntry {
  key: string
  label: string
  type: EnvFieldType
  value: string | null
}

export interface SkillEnvManifest {
  skills: Record<string, SkillEnvManifestEntry[]>
  [extraKey: string]: unknown
}

function readSkillEnvFieldsFromDisk(skillId: string): SkillEnvField[] {
  const metaPath = posix.join(PATHS.skillsDir, skillId, 'skill.json')
  if (!rtExists(metaPath)) return []
  try {
    const raw = rtReadJson<{ env?: unknown }>(metaPath)
    return normalizeEnvFields(raw?.env)
  } catch {
    return []
  }
}

function normalizeManifestValue(type: EnvFieldType, raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return null
  if (type === 'number' || type === 'boolean') {
    try {
      return validateAndNormalizeEnvValue({ key: '', type }, raw)
    } catch {
      return null
    }
  }
  return raw
}

/** 生成插件技能工具读取的 manifest，并保留既有顶层扩展元数据。 */
export function buildProfileSkillEnvManifest(
  skills: string[],
  resolvedSkillEnv: Record<string, Record<string, string>>,
  options?: {
    skillCatalog?: Array<{ id: string; env: SkillEnvField[] }>
    existingManifestText?: string
  },
): { manifest: SkillEnvManifest; jsonText: string } {
  const catalogMap = options?.skillCatalog
    ? new Map(options.skillCatalog.map((item) => [item.id, item.env]))
    : undefined
  const nextSkills: Record<string, SkillEnvManifestEntry[]> = {}

  for (const id of skills) {
    const fields = catalogMap?.get(id) ?? readSkillEnvFieldsFromDisk(id)
    const groupValues = resolvedSkillEnv[id] ?? {}
    const seen = new Set<string>()
    const entries: SkillEnvManifestEntry[] = []

    for (const field of fields) {
      if (!ENV_KEY_RE.test(field.key) || isReservedSkillEnvKey(field.key) || seen.has(field.key)) {
        continue
      }
      seen.add(field.key)
      entries.push({
        key: field.key,
        label: field.label || field.key,
        type: field.type,
        value: normalizeManifestValue(field.type, groupValues[field.key]),
      })
    }

    for (const [k, v] of Object.entries(groupValues)) {
      if (!ENV_KEY_RE.test(k) || isReservedSkillEnvKey(k) || seen.has(k) || v === '') continue
      seen.add(k)
      const inferredType: EnvFieldType = /KEY|PASSWORD|SECRET|TOKEN/i.test(k) ? 'secret' : 'text'
      entries.push({
        key: k,
        label: k,
        type: inferredType,
        value: v,
      })
    }

    nextSkills[id] = entries
  }

  let extraTopLevel: Record<string, unknown> = {}
  if (options?.existingManifestText?.trim()) {
    try {
      const parsed = JSON.parse(options.existingManifestText)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const { skills: _prevSkills, ...rest } = parsed as Record<string, unknown>
        extraTopLevel = rest
      }
    } catch {
      /* overwrite malformed existing file cleanly */
    }
  }

  const manifest: SkillEnvManifest = {
    ...extraTopLevel,
    skills: nextSkills,
  }
  return {
    manifest,
    jsonText: `${JSON.stringify(manifest, null, 2)}\n`,
  }
}
