import { posix } from 'node:path'
import type {
  ExecutorKind,
  ProfileSharedVar,
  ProfileSkillEnvState,
  SkillBindingConflict,
} from '../../../shared/types.js'
import { readLiveSkillEnvFile, readProject } from '../../infra/dsh-client.js'
import { PATHS, PROJECTS } from '../../infra/exec.js'
import {
  RUNTIME_HOME,
  rtExists,
  rtIsSymlink,
  rtListDir,
  rtMkdir,
  rtReadLink,
  rtRemoveFileSync,
  rtRemoveTree,
  rtSymlink,
  rtWriteText,
} from '../../infra/runtime.js'
import { getAgentRuntimeRegistry } from '../local-agents/index.js'
import { ensureGitExclude, writeProfileRuntimeEnv } from '../profile-env/runtime.js'
import {
  mergeGroupedEnv,
  mergeGroupedEnvRefs,
  mergeSharedEnv,
  redactGroupedEnv,
  redactGroupedEnvRefs,
  redactSharedEnv,
  sharedEnvToValueMap,
} from '../profile-env/values.js'
import { assertValidSkillId, executorSkillSubdir, listSkills } from './catalog.js'

function managedSkillDirectories(): string[] {
  return [...new Set(getAgentRuntimeRegistry().profileExecutors().map(option => option.skillDirectory))]
}

export function checkSkillConflicts(
  profileName: string | null | undefined,
  skillIds: string[],
  cloneDirOverride?: string | null,
): SkillBindingConflict[] {
  const conflicts: SkillBindingConflict[] = []
  const cleanIds = [...new Set(skillIds.map((id) => assertValidSkillId(id)))]
  if (!cleanIds.length) return conflicts

  let repoDir = String(cloneDirOverride ?? '').trim()
  if (!repoDir && profileName) {
    const project = readProject(profileName)
    repoDir = project.clone || posix.join(PROJECTS, profileName, 'repo')
  }

  const subdirs = managedSkillDirectories()
  const repoRoots = repoDir ? [...new Set([...subdirs, '.dsh/skills'])].map(subdir => posix.join(repoDir, subdir)) : []
  const globalRoots = [
    posix.join(PATHS.dshHome, 'skills'),
    ...subdirs.map(subdir => posix.join(RUNTIME_HOME, subdir)),
  ]

  for (const id of cleanIds) {
    for (const root of repoRoots) {
      const candidate = posix.join(root, id)
      if (rtExists(candidate) && !rtIsSymlink(candidate)) {
        conflicts.push({
          skillId: id,
          scope: 'repo',
          location: candidate,
          detail: `项目工作区已存在非软链真实技能目录：${candidate}`,
        })
      }
    }
    for (const root of globalRoots) {
      const candidate = posix.join(root, id)
      if (rtExists(candidate) && !rtIsSymlink(candidate)) {
        conflicts.push({
          skillId: id,
          scope: 'global',
          location: candidate,
          detail: `宿主机全局目录已存在同名技能：${candidate}`,
        })
      }
    }
  }
  return conflicts
}

export function redactProfileSkillEnv(
  skillIds: string[],
  rawEnv: Record<string, Record<string, string>> | undefined,
  allSkills = listSkills(),
): ProfileSkillEnvState {
  return redactGroupedEnv(skillIds, rawEnv, allSkills)
}

function isManagerSkillLink(linkPath: string, profileSkillsDir: string): boolean {
  if (!rtIsSymlink(linkPath)) return false
  const target = rtReadLink(linkPath)
  if (!target) return false
  return target.startsWith(`${PATHS.skillsDir}/`) || target.startsWith(`${profileSkillsDir}/`)
}

export async function syncProfileSkillsAndEnv(
  profileName: string,
  options: {
    skills: string[]
    skillEnvInput?: Record<string, Record<string, string>>
    skillEnvRefsInput?: Record<string, Record<string, string>>
    sharedEnvInput?: ProfileSharedVar[]
    clearSecrets?: Record<string, string[]>
    skipConflictIds?: string[]
    executorType?: ExecutorKind
    templateId?: string | null
    baseBranch?: string
    replaceEnv?: boolean
    replaceRefs?: boolean
    strictDependencies?: boolean
    pendingExecutorSync?: boolean
  },
): Promise<{ skills: string[]; missingSkills: string[]; envChanged: boolean; skippedRepoLinks: string[] }> {
  const allSkills = listSkills()
  const skillMap = new Map(allSkills.map((s) => [s.id, s]))
  const requestedSkills = [...new Set(options.skills.map((id) => assertValidSkillId(id)))]
  const missingSkills = requestedSkills.filter((id) => !skillMap.has(id))
  if (missingSkills.length && options.strictDependencies) {
    throw new Error(`引用的技能在统一技能库中不存在：${missingSkills.join('、')}`)
  }
  const cleanSkills = requestedSkills.filter((id) => skillMap.has(id))

  const projectPath = posix.join(PROJECTS, profileName, 'project.json')
  const project = readProject(profileName)
  const executorType: ExecutorKind = options.executorType ?? project.executorType ?? 'dsh'
  const targetSubdir = executorSkillSubdir(executorType)
  const nextSharedEnv =
    options.sharedEnvInput !== undefined
      ? mergeSharedEnv(project.sharedEnv, options.sharedEnvInput)
      : (project.sharedEnv ?? [])
  const sharedValues = sharedEnvToValueMap(nextSharedEnv)
  const prevEnv = project.skillEnv ?? {}

  const nextRefs = mergeGroupedEnvRefs(
    cleanSkills,
    project.skillEnvRefs,
    options.skillEnvRefsInput,
    nextSharedEnv,
    allSkills,
    {
      replaceRefs: options.replaceRefs,
      strictDependencies: options.strictDependencies,
      kindLabel: '技能',
    },
  )

  let nextEnv: Record<string, Record<string, string>> = {}

  if (options.replaceEnv) {
    for (const id of cleanSkills) {
      if (options.skillEnvInput?.[id]) nextEnv[id] = { ...options.skillEnvInput[id] }
    }
  } else {
    nextEnv = mergeGroupedEnv(cleanSkills, prevEnv, allSkills, {
      envInput: options.skillEnvInput,
      clearSecrets: options.clearSecrets,
      refs: nextRefs,
      sharedValues,
      replaceEnv: false,
      strictDependencies: options.strictDependencies,
      kindLabel: '技能',
    })
  }

  // 1. Update data/projects/<profile>/skills/<skill-id> symlinks
  const profileSkillsDir = posix.join(PROJECTS, profileName, 'skills')
  rtMkdir(profileSkillsDir)
  for (const existing of rtListDir(profileSkillsDir)) {
    if (!cleanSkills.includes(existing.name)) {
      const linkPath = posix.join(profileSkillsDir, existing.name)
      if (rtIsSymlink(linkPath)) rtRemoveFileSync(linkPath)
      else await rtRemoveTree(linkPath)
    }
  }
  for (const id of cleanSkills) {
    rtSymlink(posix.join(PATHS.skillsDir, id), posix.join(profileSkillsDir, id))
  }

  // 2. Sync symlinks inside main repo/ directory (clean stale Manager links in ALL executor dirs)
  const skipSet = new Set(options.skipConflictIds ?? [])
  const skippedRepoLinks: string[] = []
  const repoDir = project.clone || posix.join(PROJECTS, profileName, 'repo')
  if (rtExists(repoDir)) {
    const subdirs = managedSkillDirectories()
    for (const subdir of subdirs) {
      const dirPath = posix.join(repoDir, subdir)
      if (!rtExists(dirPath)) continue
      for (const entry of rtListDir(dirPath)) {
        const p = posix.join(dirPath, entry.name)
        const keepHere =
          subdir === targetSubdir && cleanSkills.includes(entry.name) && !skipSet.has(entry.name)
        if (!keepHere && isManagerSkillLink(p, profileSkillsDir)) {
          rtRemoveFileSync(p)
        }
      }
    }
    const repoSkillsDir = posix.join(repoDir, targetSubdir)
    if (cleanSkills.length) rtMkdir(repoSkillsDir)
    for (const id of cleanSkills) {
      const linkPath = posix.join(repoSkillsDir, id)
      if (rtExists(linkPath) && !rtIsSymlink(linkPath)) {
        skippedRepoLinks.push(id)
        continue
      }
      if (skipSet.has(id)) {
        skippedRepoLinks.push(id)
        continue
      }
      rtSymlink(posix.join(PATHS.skillsDir, id), linkPath)
    }
    ensureGitExclude(repoDir, subdirs.map(subdir => `${subdir}/`))
  }

  // 3. Write data/projects/<profile>/skills.env and skill-env.json (0600)
  const liveSkillEnvFile = await readLiveSkillEnvFile(profileName)
  const { envChanged } = writeProfileRuntimeEnv(profileName, {
    skills: cleanSkills,
    skillEnv: nextEnv,
    skillEnvRefs: nextRefs,
    sharedEnv: nextSharedEnv,
    baseBranch: options.baseBranch,
    skillCatalog: allSkills,
    liveSkillEnvFile,
  })

  // 4. Persist project.json
  const nextProject = {
    ...project,
    ...(options.templateId !== undefined ? { templateId: options.templateId } : {}),
    ...(options.executorType !== undefined ? { executorType } : {}),
    ...(options.pendingExecutorSync !== undefined
      ? { pendingExecutorSync: options.pendingExecutorSync }
      : {}),
    skills: cleanSkills,
    skillEnv: nextEnv,
    skillEnvRefs: nextRefs,
    ...(options.sharedEnvInput !== undefined ? { sharedEnv: nextSharedEnv } : {}),
  }
  rtWriteText(projectPath, `${JSON.stringify(nextProject, null, 2)}\n`)

  return { skills: cleanSkills, missingSkills, envChanged, skippedRepoLinks }
}

export function getProfileSkillsState(profileName: string) {
  const project = readProject(profileName)
  const allSkills = listSkills()
  const skills = (project.skills ?? []).filter((id) => allSkills.some((s) => s.id === id))
  const executorType: ExecutorKind = project.executorType ?? 'dsh'
  return {
    templateId: project.templateId ?? null,
    executorType,
    skills,
    skillEnv: redactProfileSkillEnv(skills, project.skillEnv, allSkills),
    skillEnvRefs: redactGroupedEnvRefs(skills, project.skillEnvRefs, project.sharedEnv),
    sharedEnv: redactSharedEnv(project.sharedEnv),
    availableSkills: allSkills,
    conflicts: checkSkillConflicts(profileName, skills),
  }
}
