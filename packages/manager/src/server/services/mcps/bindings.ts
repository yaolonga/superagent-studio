import { posix } from 'node:path'
import type { ExecutorKind, ProfileMcpEnvState, ProfileSharedVar } from '../../../shared/types.js'
import { readLiveSkillEnvFile, readProject } from '../../infra/dsh-client.js'
import { PROJECTS } from '../../infra/exec.js'
import {
  rtExists,
  rtIsSymlink,
  rtReadLink,
  rtReadText,
  rtRemoveFileSync,
  rtSymlink,
  rtWriteText,
} from '../../infra/runtime.js'
import { requireProfileExecutor } from '../local-agents/index.js'
import { ensureGitExclude, writeProfileRuntimeEnv } from '../profile-env/runtime.js'
import {
  mergeGroupedEnv,
  mergeGroupedEnvRefs,
  mergeSharedEnv,
  mcpEnvVarName,
  redactGroupedEnv,
  redactGroupedEnvRefs,
  redactSharedEnv,
  resolveEffectiveGroupValues,
  sharedEnvToValueMap,
} from '../profile-env/values.js'
import { assertValidMcpId, listMcps } from './definitions.js'
import { applyManagedMcpOverlay, renderExecutorMcpJson } from './render.js'

export function redactProfileMcpEnv(
  mcpIds: string[],
  rawEnv: Record<string, Record<string, string>> | undefined,
  allMcps = listMcps(),
): ProfileMcpEnvState {
  return redactGroupedEnv(mcpIds, rawEnv, allMcps)
}

export async function syncProfileMcpsAndEnv(
  profileName: string,
  options: {
    mcps: string[]
    mcpEnvInput?: Record<string, Record<string, string>>
    mcpEnvRefsInput?: Record<string, Record<string, string>>
    sharedEnvInput?: ProfileSharedVar[]
    clearSecrets?: Record<string, string[]>
    executorType?: ExecutorKind
    replaceEnv?: boolean
    replaceRefs?: boolean
    strictDependencies?: boolean
  },
): Promise<{
  mcps: string[]
  missingMcps: string[]
  envChanged: boolean
  overlayChanged: boolean
  mcpJsonChanged: boolean
  skippedRepoMcpLink: boolean
}> {
  const allMcps = listMcps()
  const mcpMap = new Map(allMcps.map((m) => [m.id, m]))
  const requestedMcps = [...new Set(options.mcps.map((id) => assertValidMcpId(id)))]
  const missingMcps = requestedMcps.filter((id) => !mcpMap.has(id))
  if (missingMcps.length && options.strictDependencies) {
    throw new Error(`引用的 MCP 服务不存在：${missingMcps.join('、')}`)
  }
  const cleanMcps = requestedMcps.filter((id) => mcpMap.has(id))
  const resolvedDefs = cleanMcps.map((id) => mcpMap.get(id)!)

  const seenServerNames = new Set<string>()
  for (const def of resolvedDefs) {
    if (seenServerNames.has(def.serverName)) {
      throw new Error(`绑定的 MCP 服务存在重复的 serverName：${def.serverName}`)
    }
    seenServerNames.add(def.serverName)
  }

  const projectPath = posix.join(PROJECTS, profileName, 'project.json')
  const project = readProject(profileName)
  const executorType: ExecutorKind = options.executorType ?? project.executorType ?? 'dsh'
  const { mcp } = requireProfileExecutor(executorType)
  const nextSharedEnv =
    options.sharedEnvInput !== undefined
      ? mergeSharedEnv(project.sharedEnv, options.sharedEnvInput)
      : (project.sharedEnv ?? [])
  const sharedValues = sharedEnvToValueMap(nextSharedEnv)

  const nextRefs = mergeGroupedEnvRefs(
    cleanMcps,
    project.mcpEnvRefs,
    options.mcpEnvRefsInput,
    nextSharedEnv,
    allMcps,
    {
      replaceRefs: options.replaceRefs,
      strictDependencies: options.strictDependencies,
      kindLabel: 'MCP 服务',
    },
  )

  const nextEnv = mergeGroupedEnv(cleanMcps, project.mcpEnv ?? {}, allMcps, {
    envInput: options.mcpEnvInput,
    clearSecrets: options.clearSecrets,
    refs: nextRefs,
    sharedValues,
    replaceEnv: options.replaceEnv,
    strictDependencies: options.strictDependencies,
    kindLabel: 'MCP 服务',
  })

  const effectiveMcpEnv = resolveEffectiveGroupValues(cleanMcps, nextEnv, nextRefs, nextSharedEnv)

  // ID 的 -/_ 与变量名分隔符可能生成相同的运行时键；在写入前阻止串用凭据。
  const variableOwners = new Map<string, { id: string; key: string }>()
  for (const def of resolvedDefs) {
    const keys = new Set([
      ...def.env.map((field) => field.key),
      ...Object.keys(effectiveMcpEnv[def.id] ?? {}),
    ])
    const templates = [
      ...(def.args ?? []),
      def.cwd ?? '',
      def.url ?? '',
      ...Object.values(def.envTemplate ?? {}),
      ...Object.values(def.headersTemplate ?? {}),
    ]
    for (const template of templates) {
      for (const match of template.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) keys.add(match[1])
    }
    for (const key of keys) {
      const variable = mcpEnvVarName(def.id, key)
      const owner = variableOwners.get(variable)
      if (owner && owner.id !== def.id) {
        throw new Error(
          `MCP 服务「${owner.id}」的变量 ${owner.key} 与「${def.id}」的变量 ${key} 使用相同运行时变量 ${variable}，请调整服务 ID 或变量名`,
        )
      }
      variableOwners.set(variable, { id: def.id, key })
    }
  }

  // 1. Update skills.env and skill-env.json (unified runtime env for skills + baseBranch + MCP vars)
  const liveSkillEnvFile = await readLiveSkillEnvFile(profileName)
  const { envChanged } = writeProfileRuntimeEnv(profileName, {
    mcps: cleanMcps,
    mcpEnv: nextEnv,
    mcpEnvRefs: nextRefs,
    sharedEnv: nextSharedEnv,
    liveSkillEnvFile,
  })

  // 2. Sync machine.patch.yml for DSH executor (or strip managed MCP block for non-DSH)
  const overlayPath = posix.join(PROJECTS, profileName, 'machine.patch.yml')
  let overlayChanged = false
  if (rtExists(overlayPath)) {
    const prevOverlay = rtReadText(overlayPath)
    const nextOverlay = applyManagedMcpOverlay(prevOverlay, mcp === 'dsh-overlay' ? resolvedDefs : [])
    if (nextOverlay !== prevOverlay) {
      rtWriteText(overlayPath, nextOverlay)
      overlayChanged = true
    }
  }

  // 3. Sync data/projects/<profile>/mcp.json + repo/.mcp.json for external executors
  const profileMcpJson = posix.join(PROJECTS, profileName, 'mcp.json')
  let mcpJsonChanged = false
  if (cleanMcps.length && mcp === 'workspace-json') {
    const nextMcpJson = renderExecutorMcpJson(resolvedDefs, effectiveMcpEnv)
    const prevMcpJson = rtExists(profileMcpJson) ? rtReadText(profileMcpJson) : ''
    if (nextMcpJson !== prevMcpJson) {
      rtWriteText(profileMcpJson, nextMcpJson, 0o600)
      mcpJsonChanged = true
    }
  } else if (rtExists(profileMcpJson)) {
    rtRemoveFileSync(profileMcpJson)
    mcpJsonChanged = true
  }

  let skippedRepoMcpLink = false
  const repoDir = project.clone || posix.join(PROJECTS, profileName, 'repo')
  if (rtExists(repoDir)) {
    const repoMcpJson = posix.join(repoDir, '.mcp.json')
    const isManagedLink = rtIsSymlink(repoMcpJson) && rtReadLink(repoMcpJson) === profileMcpJson
    if (cleanMcps.length && mcp === 'workspace-json') {
      if (rtExists(repoMcpJson) && !rtIsSymlink(repoMcpJson)) {
        skippedRepoMcpLink = true
      } else {
        rtSymlink(profileMcpJson, repoMcpJson)
        ensureGitExclude(repoDir, ['.mcp.json'])
      }
    } else if (isManagedLink) {
      rtRemoveFileSync(repoMcpJson)
    }
  }

  // 4. Persist project.json
  const nextProject = {
    ...project,
    ...(options.executorType !== undefined ? { executorType } : {}),
    mcps: cleanMcps,
    mcpEnv: nextEnv,
    mcpEnvRefs: nextRefs,
    ...(options.sharedEnvInput !== undefined ? { sharedEnv: nextSharedEnv } : {}),
  }
  rtWriteText(projectPath, `${JSON.stringify(nextProject, null, 2)}\n`)

  return { mcps: cleanMcps, missingMcps, envChanged, overlayChanged, mcpJsonChanged, skippedRepoMcpLink }
}

export function getProfileMcpsState(profileName: string) {
  const project = readProject(profileName)
  const allMcps = listMcps()
  const mcps = (project.mcps ?? []).filter((id) => allMcps.some((m) => m.id === id))
  const executorType: ExecutorKind = project.executorType ?? 'dsh'
  return {
    mcps,
    mcpEnv: redactProfileMcpEnv(mcps, project.mcpEnv, allMcps),
    mcpEnvRefs: redactGroupedEnvRefs(mcps, project.mcpEnvRefs, project.sharedEnv),
    sharedEnv: redactSharedEnv(project.sharedEnv),
    availableMcps: allMcps,
    executorType,
  }
}
