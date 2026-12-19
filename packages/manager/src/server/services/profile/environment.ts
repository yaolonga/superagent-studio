import { posix } from 'node:path'
import type { ExecutorKind, ProfileSharedVar } from '../../../shared/types.js'
import { readLiveSkillEnvFile, readOverlay, readProject } from '../../infra/dsh-client.js'
import { PROJECTS, isPortListening } from '../../infra/exec.js'
import { rtWriteText } from '../../infra/runtime.js'
import { syncProfileMcpsAndEnv } from '../mcps/bindings.js'
import { listMcps } from '../mcps/definitions.js'
import { writeProfileRuntimeEnv } from '../profile-env/runtime.js'
import { mergeSharedEnv, redactSharedEnv, validateAndNormalizeEnvValue } from '../profile-env/values.js'
import { syncProfileSkillsAndEnv } from '../skills/bindings.js'
import { listSkills } from '../skills/catalog.js'
import { applyWorkflowTemplateTransactional, syncExecutorPrepareRuntime } from '../workflow-apply.js'
import { withProfileWorkflowMutation } from '../release/service.js'

export interface ProfileEnvironmentDeps {
  ensureScript: () => void
  serviceAction: (name: string, action: string) => Promise<{
    ok: boolean; error?: string; skipped?: boolean; output?: string
  }>
  waitReady: (name: string, timeoutMs?: number) => Promise<boolean>
}

export async function applyWorkflowTemplateToProfile(
  profileName: string,
  options: Parameters<typeof applyWorkflowTemplateTransactional>[1],
  deps: ProfileEnvironmentDeps,
) {
  return applyWorkflowTemplateTransactional(profileName, options, {
    ensureScript: deps.ensureScript,
    ensureRunningAndReady: async (name, port) => {
      if (!isPortListening(port)) {
        const started = await deps.serviceAction(name, 'start')
        if (started.skipped) {
          throw new Error(started.error || started.output || '服务启动已跳过，请先启动 Profile 后再应用模板')
        }
        if (!started.ok) throw new Error(started.error || '启动服务以应用模板失败')
      }
      if (!await deps.waitReady(name, 30_000)) throw new Error('启动服务后未就绪，模板未应用')
    },
  })
}

export function getProfileSharedEnvState(profileName: string) {
  const project = readProject(profileName)
  return {
    sharedEnv: redactSharedEnv(project.sharedEnv),
  }
}

export function saveProfileSharedEnv(
  profileName: string, input: Parameters<typeof saveProfileSharedEnvUnlocked>[1], deps: ProfileEnvironmentDeps,
): ReturnType<typeof saveProfileSharedEnvUnlocked> {
  return withProfileWorkflowMutation(profileName, () => saveProfileSharedEnvUnlocked(profileName, input, deps))
}

async function saveProfileSharedEnvUnlocked(
  profileName: string,
  input: {
    sharedEnv?: ProfileSharedVar[]
    restart?: boolean
  },
  deps: ProfileEnvironmentDeps,
) {
  deps.ensureScript()
  const overlay = readOverlay(profileName)
  const running = Boolean(overlay.port && isPortListening(overlay.port))
  const project = readProject(profileName)
  const nextSharedEnv = mergeSharedEnv(project.sharedEnv, input.sharedEnv ?? [])
  const nextMap = new Map(nextSharedEnv.map((s) => [s.key, s]))

  const validateRefsAgainstShared = (
    itemIds: string[],
    refs: Record<string, Record<string, string>> | undefined,
    catalog: Array<{ id: string; name?: string; env: Array<{ key: string; type: any; required?: boolean }> }>,
    kindLabel: string,
  ) => {
    const itemMap = new Map(catalog.map((c) => [c.id, c]))
    for (const id of itemIds) {
      const groupRefs = refs?.[id]
      if (!groupRefs) continue
      const meta = itemMap.get(id)
      const fieldMap = new Map((meta?.env ?? []).map((f) => [f.key, f]))
      for (const [fieldKey, sharedKey] of Object.entries(groupRefs)) {
        if (!fieldMap.has(fieldKey)) continue
        const target = nextMap.get(sharedKey)
        if (!target) {
          throw new Error(
            `共享变量「${sharedKey}」正被${kindLabel}「${meta?.name ?? id}」的变量 ${fieldKey} 引用，请先在对应变量中取消引用后再删除`,
          )
        }
        const field = fieldMap.get(fieldKey)!
        if (field.required && (!target.value || target.value === '')) {
          throw new Error(
            `共享变量「${sharedKey}」正被${kindLabel}「${meta?.name ?? id}」的必填变量 ${fieldKey} 引用，值不能为空`,
          )
        }
        if (target.value) {
          validateAndNormalizeEnvValue(
            field,
            target.value,
            `${kindLabel}「${meta?.name ?? id}」引用的共享变量`,
          )
        }
      }
    }
  }

  validateRefsAgainstShared(project.skills ?? [], project.skillEnvRefs, listSkills(), '技能')
  validateRefsAgainstShared(project.mcps ?? [], project.mcpEnvRefs, listMcps(), 'MCP 服务')

  let envChanged = false
  let mcpJsonChanged = false
  if ((project.mcps ?? []).length > 0) {
    const mcpSync = await syncProfileMcpsAndEnv(profileName, {
      mcps: project.mcps ?? [],
      sharedEnvInput: input.sharedEnv ?? [],
    })
    envChanged = mcpSync.envChanged
    mcpJsonChanged = mcpSync.mcpJsonChanged
  } else {
    const liveSkillEnvFile = running ? await readLiveSkillEnvFile(profileName) : undefined
    const envRes = writeProfileRuntimeEnv(profileName, {
      sharedEnv: nextSharedEnv,
      liveSkillEnvFile,
    })
    envChanged = envRes.envChanged
    const nextProject = { ...project, sharedEnv: nextSharedEnv }
    rtWriteText(
      posix.join(PROJECTS, profileName, 'project.json'),
      `${JSON.stringify(nextProject, null, 2)}\n`,
    )
  }

  let restarted = false
  if ((envChanged || mcpJsonChanged) && input.restart !== false && running) {
    const res = await deps.serviceAction(profileName, 'restart')
    restarted = res.ok && !res.skipped
    if (restarted) await deps.waitReady(profileName, 30_000).catch(() => {})
  }
  return {
    sharedEnv: redactSharedEnv(nextSharedEnv),
    envChanged,
    mcpJsonChanged,
    restarted,
  }
}

export function saveProfileSkillsConfig(
  profileName: string, input: Parameters<typeof saveProfileSkillsConfigUnlocked>[1], deps: ProfileEnvironmentDeps,
): ReturnType<typeof saveProfileSkillsConfigUnlocked> {
  return withProfileWorkflowMutation(profileName, () => saveProfileSkillsConfigUnlocked(profileName, input, deps))
}

async function saveProfileSkillsConfigUnlocked(
  profileName: string,
  input: {
    skills: string[]
    skillEnv?: Record<string, Record<string, string>>
    skillEnvRefs?: Record<string, Record<string, string>>
    sharedEnv?: ProfileSharedVar[]
    clearSecrets?: Record<string, string[]>
    skipConflictIds?: string[]
    executorType?: ExecutorKind
    templateId?: string | null
    restart?: boolean
  },
  deps: ProfileEnvironmentDeps,
) {
  deps.ensureScript()
  const overlay = readOverlay(profileName)
  const running = Boolean(overlay.port && isPortListening(overlay.port))
  const prevProject = readProject(profileName)
  const prevExecutor: ExecutorKind = prevProject.executorType ?? 'dsh'
  const nextExecutorType: ExecutorKind = input.executorType ?? prevExecutor
  if (input.templateId !== undefined && (input.templateId || null) !== (prevProject.templateId ?? null)) {
    throw new Error('变更工作流模板请使用「应用模板规则」，以同步日常开发和发布提示词')
  }

  const syncResult = await syncProfileSkillsAndEnv(profileName, {
    skills: input.skills ?? [],
    skillEnvInput: input.skillEnv,
    skillEnvRefsInput: input.skillEnvRefs,
    replaceRefs: input.skillEnvRefs !== undefined,
    sharedEnvInput: input.sharedEnv,
    clearSecrets: input.clearSecrets,
    skipConflictIds: input.skipConflictIds,
    executorType: nextExecutorType,
    strictDependencies: true,
    pendingExecutorSync: !running ? true : undefined,
  })

  let mcpOverlayChanged = false
  let mcpEnvChanged = false
  let mcpJsonChanged = false
  if (nextExecutorType !== prevExecutor || input.sharedEnv !== undefined) {
    const mcpSync = await syncProfileMcpsAndEnv(profileName, {
      mcps: prevProject.mcps ?? [],
      mcpEnvInput: prevProject.mcpEnv ?? {},
      mcpEnvRefsInput: prevProject.mcpEnvRefs ?? {},
      sharedEnvInput: input.sharedEnv,
      replaceEnv: true,
      replaceRefs: true,
      executorType: nextExecutorType,
    })
    mcpOverlayChanged = mcpSync.overlayChanged
    mcpEnvChanged = mcpSync.envChanged
    mcpJsonChanged = mcpSync.mcpJsonChanged
  }

  if (running) {
    await syncExecutorPrepareRuntime(profileName, deps.ensureScript)
  }

  let restarted = false
  if (
    (syncResult.envChanged || mcpEnvChanged || mcpOverlayChanged || mcpJsonChanged) &&
    input.restart !== false &&
    running
  ) {
    const res = await deps.serviceAction(profileName, 'restart')
    restarted = res.ok && !res.skipped
    if (restarted) await deps.waitReady(profileName, 30_000).catch(() => {})
  }
  return { ...syncResult, restarted }
}
export function saveProfileMcpsConfig(
  profileName: string, input: Parameters<typeof saveProfileMcpsConfigUnlocked>[1], deps: ProfileEnvironmentDeps,
): ReturnType<typeof saveProfileMcpsConfigUnlocked> {
  return withProfileWorkflowMutation(profileName, () => saveProfileMcpsConfigUnlocked(profileName, input, deps))
}

async function saveProfileMcpsConfigUnlocked(
  profileName: string,
  input: {
    mcps: string[]
    mcpEnv?: Record<string, Record<string, string>>
    mcpEnvRefs?: Record<string, Record<string, string>>
    sharedEnv?: ProfileSharedVar[]
    clearSecrets?: Record<string, string[]>
    executorType?: ExecutorKind
    restart?: boolean
  },
  deps: ProfileEnvironmentDeps,
) {
  deps.ensureScript()
  const overlay = readOverlay(profileName)
  const running = Boolean(overlay.port && isPortListening(overlay.port))
  const prevProject = readProject(profileName)
  const nextExecutorType: ExecutorKind = input.executorType ?? prevProject.executorType ?? 'dsh'

  const syncResult = await syncProfileMcpsAndEnv(profileName, {
    mcps: input.mcps ?? [],
    mcpEnvInput: input.mcpEnv,
    mcpEnvRefsInput: input.mcpEnvRefs,
    replaceRefs: input.mcpEnvRefs !== undefined,
    sharedEnvInput: input.sharedEnv,
    clearSecrets: input.clearSecrets,
    executorType: nextExecutorType,
    strictDependencies: true,
  })

  if (running) {
    await syncExecutorPrepareRuntime(profileName, deps.ensureScript)
  }

  let restarted = false
  if (
    (syncResult.envChanged || syncResult.overlayChanged || syncResult.mcpJsonChanged) &&
    input.restart !== false &&
    running
  ) {
    const res = await deps.serviceAction(profileName, 'restart')
    restarted = res.ok && !res.skipped
    if (restarted) await deps.waitReady(profileName, 30_000).catch(() => {})
  }
  return { ...syncResult, restarted }
}
