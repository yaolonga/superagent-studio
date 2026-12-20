import { posix } from 'node:path'
import { applyManagedReleaseSection } from '../../shared/release-workflow.js'
import type { ExecutorKind, WorkflowTemplate } from '../../shared/types.js'
import { type ProjectMeta, management, readOverlay, readProject } from '../infra/dsh-client.js'
import { PROJECTS, isPortListening } from '../infra/exec.js'
import { rtWriteText } from '../infra/runtime.js'
import { requireProfileExecutor } from './local-agents/index.js'
import { syncProfileMcpsAndEnv } from './mcps/bindings.js'
import { listMcps } from './mcps/definitions.js'
import { writeReleaseProject } from './release/persistence.js'
import { type DeliveryChange, rollbackDeliveryPrompt, syncDeliveryPrompt } from './release/prompt-sync.js'
import { resolveReleaseWorkflow, withProfileWorkflowMutation } from './release/service.js'
import { requireProjectRepository } from './repositories/profile.js'
import { requireRepositoryStrategy } from './repositories/registry.js'
import { syncProfileSkillsAndEnv } from './skills/bindings.js'
import { listSkills } from './skills/catalog.js'
import {
  applyManagedDeliverySection,
  buildPrepareCommand,
  getTemplate,
  renderDeliveryPrompt,
} from './templates.js'

export interface WorkflowApplyDeps {
  ensureScript: () => void
  ensureRunningAndReady: (profileName: string, port: number) => Promise<void>
}

export function resolveProfileBaseBranch(project: ProjectMeta, template?: WorkflowTemplate | null): string {
  if (template) return template.workflow.baseBranch.trim()
  const raw = String(project.repository?.branch ?? '').trim()
  return !raw || raw === 'HEAD' ? '' : raw
}

export function resolveProfileRepositoryUrl(project: ProjectMeta): string {
  const repository = requireProjectRepository(project)
  return requireRepositoryStrategy(repository.provider).cloneUrl(repository.baseUrl, repository.repo)
}

export function buildGithubSourceWithBaseBranch(
  sourceEntry: { installed?: boolean; value?: Record<string, any> } | undefined,
  baseBranch: string,
): Record<string, any> | null {
  const value = sourceEntry?.value
  if (sourceEntry?.installed === false || !value?.config || typeof value.config !== 'object') return null
  const current = String(value.config.baseBranch ?? '').trim()
  const target = baseBranch.trim()
  if (current === target) return null
  return { ...value, config: { ...value.config, baseBranch: target } }
}

async function putOrchestratorBlock(
  base: string,
  cookie: string,
  path: string,
  body: unknown,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const res = await fetch(`${base}${path}`, {
    method: 'PUT',
    headers: {
      'x-orchestrator-request': '1',
      origin: base,
      cookie,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
  if (res.ok) return { ok: true, status: res.status }
  const errBody = (await res.json().catch(() => ({}))) as any
  return { ok: false, status: res.status, error: errBody.error ?? `HTTP ${res.status}` }
}

export async function syncExecutorPrepareRuntime(
  profileName: string,
  ensureScript: () => void,
): Promise<boolean> {
  ensureScript()
  const overlay = readOverlay(profileName)
  if (!overlay.port || !isPortListening(overlay.port)) return false
  const client = await management(overlay.port)
  if (!client) return false

  const project = readProject(profileName)
  const cloneDir = project.clone || posix.join(PROJECTS, profileName, 'repo')
  const repoUrl = resolveProfileRepositoryUrl(project)

  const tpl = project.templateId
    ? (() => {
        try {
          return getTemplate(project.templateId!)
        } catch {
          return null
        }
      })()
    : null
  const executorType: ExecutorKind = project.executorType ?? 'dsh'
  const baseBranch = resolveProfileBaseBranch(project, null)
  const nextPrepare = buildPrepareCommand({
    profileName,
    cloneDir,
    repoUrl,
    baseBranch,
    branchPrefix: tpl?.workflow.branchPrefix ?? 'agent',
    linkNodeModules: Boolean(tpl?.workflow.linkNodeModules),
    workspace: requireProfileExecutor(executorType),
  })

  const settings = await client.get('settings')
  const execBlock = settings.blocks?.executor
  if (!execBlock) return false
  if (execBlock.value.prepare !== nextPrepare) {
    const res = await putOrchestratorBlock(
      client.base,
      client.cookie,
      '/orchestrator/api/settings/executor',
      {
        value: { ...execBlock.value, prepare: nextPrepare },
        revision: execBlock.revision,
      },
    )
    if (!res.ok) throw new Error(`同步运行时 prepare 配置失败：${res.error}`)
  }
  const githubSource = (settings.sources ?? []).find((item: any) => item.id === 'github')
  const nextGithubSource = buildGithubSourceWithBaseBranch(githubSource, baseBranch)
  if (nextGithubSource) {
    const ghRes = await putOrchestratorBlock(
      client.base,
      client.cookie,
      '/orchestrator/api/settings/source:github',
      { value: nextGithubSource, revision: githubSource.revision },
    )
    if (!ghRes.ok) throw new Error(`同步运行时 source:github baseBranch 失败：${ghRes.error}`)
  }
  if (project.pendingExecutorSync) {
    const nextProject = { ...readProject(profileName), pendingExecutorSync: false }
    rtWriteText(
      posix.join(PROJECTS, profileName, 'project.json'),
      `${JSON.stringify(nextProject, null, 2)}\n`,
    )
  }
  return true
}

export function applyWorkflowTemplateTransactional(
  profileName: string,
  options: Parameters<typeof applyWorkflowTemplateUnlocked>[1],
  deps: WorkflowApplyDeps,
): ReturnType<typeof applyWorkflowTemplateUnlocked> {
  return withProfileWorkflowMutation(profileName, () => applyWorkflowTemplateUnlocked(profileName, options, deps))
}

async function applyWorkflowTemplateUnlocked(
  profileName: string,
  options: {
    templateId?: string | null
    reviewGate?: boolean
    baseBranch?: string
    branchPrefix?: string
    linkNodeModules?: boolean
    deliveryPrompt?: string
    applySkills?: boolean
    applyMcps?: boolean
  },
  deps: WorkflowApplyDeps,
): Promise<{
  ok: boolean
  reviewGate: boolean
  prepare: string
  deliveryApplied: boolean
  baseBranch: string
  needRestart: boolean
}> {
  deps.ensureScript()
  const overlay = readOverlay(profileName)
  if (!overlay.port) throw new Error(`找不到 ${profileName} 的端口配置`)
  const prevProject = readProject(profileName)
  const cloneDir = prevProject.clone || posix.join(PROJECTS, profileName, 'repo')
  const repoUrl = resolveProfileRepositoryUrl(prevProject)

  const tpl = options.templateId ? getTemplate(options.templateId) : null
  const release = resolveReleaseWorkflow(prevProject, tpl?.id ?? null)
  const knownSkillIds = new Set(listSkills().map((s) => s.id))
  if (options.applySkills && tpl?.skills.length) {
    const missing = tpl.skills.filter((id) => !knownSkillIds.has(id))
    if (missing.length) {
      throw new Error(`模板「${tpl.name}」依赖的技能在统一技能库中不存在：${missing.join('、')}`)
    }
  }
  const knownMcpIds = new Set(listMcps().map((m) => m.id))
  if (options.applyMcps && tpl?.mcps?.length) {
    const missing = tpl.mcps.filter((id) => !knownMcpIds.has(id))
    if (missing.length) {
      throw new Error(`模板「${tpl.name}」依赖的 MCP 服务不存在：${missing.join('、')}`)
    }
  }

  const baseBranch = (
    options.baseBranch !== undefined
      ? options.baseBranch
      : tpl
        ? tpl.workflow.baseBranch
        : resolveProfileBaseBranch(prevProject, null)
  ).trim()
  const nextStoredBranch = baseBranch || 'HEAD'
  const branchPrefix =
    options.branchPrefix !== undefined ? options.branchPrefix : (tpl?.workflow.branchPrefix ?? 'agent')
  const linkNodeModules =
    options.linkNodeModules !== undefined ? options.linkNodeModules : Boolean(tpl?.workflow.linkNodeModules)
  const reviewGate =
    options.reviewGate !== undefined ? options.reviewGate : Boolean(tpl?.executorDefaults.reviewGate)
  const executorType: ExecutorKind = prevProject.executorType ?? 'dsh'

  const prepare = buildPrepareCommand({
    profileName,
    cloneDir,
    repoUrl,
    baseBranch,
    branchPrefix,
    linkNodeModules,
    workspace: requireProfileExecutor(executorType),
  })

  await deps.ensureRunningAndReady(profileName, overlay.port)
  const client = await management(overlay.port)
  if (!client) throw new Error('管理 API 不可用，请检查服务是否就绪')

  // Capture snapshots BEFORE mutating any runtime or local state
  const settingsSnap = await client.get('settings')
  const execBlock = settingsSnap.blocks?.executor
  if (!execBlock) throw new Error('未找到 executor 配置块')
  const prevExecutorValue = execBlock.value
  const githubSource = (settingsSnap.sources ?? []).find((item: any) => item.id === 'github')
  const prevGithubSourceValue = githubSource?.value ? JSON.parse(JSON.stringify(githubSource.value)) : null

  let executorMutated = false
  let githubSourceMutated = false
  let promptChange: DeliveryChange | undefined
  const prevSkills = [...(prevProject.skills ?? [])]
  const prevSkillEnv = JSON.parse(JSON.stringify(prevProject.skillEnv ?? {}))
  const prevMcps = [...(prevProject.mcps ?? [])]
  const prevMcpEnv = JSON.parse(JSON.stringify(prevProject.mcpEnv ?? {}))

  try {
    const execPut = await putOrchestratorBlock(
      client.base,
      client.cookie,
      '/orchestrator/api/settings/executor',
      {
        value: { ...prevExecutorValue, prepare, reviewGate },
        revision: execBlock.revision,
      },
    )
    if (!execPut.ok) throw new Error(`更新 executor 配置失败：${execPut.error}`)
    executorMutated = true

    const nextGithubSource = buildGithubSourceWithBaseBranch(githubSource, baseBranch)
    if (nextGithubSource) {
      const ghPut = await putOrchestratorBlock(
        client.base,
        client.cookie,
        '/orchestrator/api/settings/source:github',
        { value: nextGithubSource, revision: githubSource.revision },
      )
      if (!ghPut.ok) throw new Error(`更新 source:github baseBranch 失败：${ghPut.error}`)
      githubSourceMutated = true
    }

    // 2. Replace or remove controlled template delivery section (and verify save!)
    const rawDelivery =
      options.deliveryPrompt !== undefined ? options.deliveryPrompt : (tpl?.promptOverrides?.delivery ?? '')
    const renderedDelivery = renderDeliveryPrompt(rawDelivery, { baseBranch, branchPrefix })
    let deliveryApplied = false
    await syncDeliveryPrompt(client, (currentDelivery) => {
      const next = applyManagedReleaseSection(applyManagedDeliverySection(currentDelivery, renderedDelivery), release.preview)
      deliveryApplied = next !== currentDelivery.trim() || Boolean(renderedDelivery)
      return next
    }, change => { promptChange = change })

    // 3. Persist skills, mcps, env (including DSH_SUPERAGENT_BASE_BRANCH fallback) and explicit branch
    const targetSkills =
      options.applySkills && tpl ? [...new Set([...prevSkills, ...tpl.skills])] : prevSkills
    await syncProfileSkillsAndEnv(profileName, {
      skills: targetSkills,
      skillEnvInput: prevSkillEnv,
      replaceEnv: true,
      strictDependencies: Boolean(options.applySkills && tpl?.skills.length),
      executorType,
      templateId: tpl ? tpl.id : null,
      baseBranch,
      pendingExecutorSync: false,
    })

    const targetMcps = options.applyMcps && tpl?.mcps ? [...new Set([...prevMcps, ...tpl.mcps])] : prevMcps
    const mcpSync = await syncProfileMcpsAndEnv(profileName, {
      mcps: targetMcps,
      mcpEnvInput: prevMcpEnv,
      replaceEnv: true,
      strictDependencies: Boolean(options.applyMcps && tpl?.mcps?.length),
      executorType,
    })

    const latest = readProject(profileName)
    if (resolveReleaseWorkflow(latest, tpl?.id ?? null).preview !== release.preview) {
      throw new Error('应用期间发布配置或模板已更新，请重新加载后重试')
    }
    const updatedProject: ProjectMeta = {
      ...latest,
      templateId: tpl ? tpl.id : null,
      executorType,
      pendingExecutorSync: false,
      repository: { ...requireProjectRepository(latest), branch: nextStoredBranch },
    }
    writeReleaseProject(profileName, updatedProject)

    return {
      ok: true,
      reviewGate,
      prepare,
      deliveryApplied,
      baseBranch: nextStoredBranch,
      needRestart: Boolean(mcpSync.overlayChanged || mcpSync.envChanged || mcpSync.mcpJsonChanged),
    }
  } catch (err) {
    // Compensating rollback in reverse order
    try {
      await syncProfileSkillsAndEnv(profileName, {
        skills: prevSkills,
        skillEnvInput: prevSkillEnv,
        skillEnvRefsInput: prevProject.skillEnvRefs ?? {},
        sharedEnvInput: prevProject.sharedEnv ?? [],
        replaceEnv: true,
        replaceRefs: true,
        executorType: prevProject.executorType ?? 'dsh',
        templateId: prevProject.templateId ?? null,
        pendingExecutorSync: Boolean(prevProject.pendingExecutorSync),
      })
      await syncProfileMcpsAndEnv(profileName, {
        mcps: prevMcps,
        mcpEnvInput: prevMcpEnv,
        mcpEnvRefsInput: prevProject.mcpEnvRefs ?? {},
        sharedEnvInput: prevProject.sharedEnv ?? [],
        replaceEnv: true,
        replaceRefs: true,
        executorType: prevProject.executorType ?? 'dsh',
      })
      const latest = readProject(profileName)
      writeReleaseProject(profileName,
        { ...latest, templateId: prevProject.templateId ?? null,
          executorType: prevProject.executorType ?? 'dsh',
          pendingExecutorSync: prevProject.pendingExecutorSync,
          repository: { ...requireProjectRepository(latest), branch: prevProject.repository!.branch },
        },
      )
    } catch {
      /* best effort rollback */
    }
    let promptRollbackError = ''
    if (promptChange) {
      try {
        await rollbackDeliveryPrompt(client, promptChange)
      } catch (rollbackError) {
        promptRollbackError = `；提示词补偿未完成：${String((rollbackError as Error).message)}`
      }
    }
    if (githubSourceMutated && prevGithubSourceValue) {
      try {
        const latestSettings = await client.get('settings')
        const rev = (latestSettings.sources ?? []).find((item: any) => item.id === 'github')?.revision
        if (typeof rev === 'number') {
          await putOrchestratorBlock(client.base, client.cookie, '/orchestrator/api/settings/source:github', {
            value: prevGithubSourceValue,
            revision: rev,
          })
        }
      } catch {
        /* best effort rollback */
      }
    }
    if (executorMutated) {
      try {
        const latestSettings = await client.get('settings')
        const latestExecutor = latestSettings.blocks?.executor
        if (latestExecutor) {
          const { value, revision } = latestExecutor
          await putOrchestratorBlock(client.base, client.cookie, '/orchestrator/api/settings/executor', {
            value: {
              ...value,
              ...(value.prepare === prepare ? { prepare: prevExecutorValue.prepare } : {}),
              ...(value.reviewGate === reviewGate ? { reviewGate: prevExecutorValue.reviewGate } : {}),
            },
            revision,
          })
        }
      } catch {
        /* best effort rollback */
      }
    }
    if (promptRollbackError) throw new Error(`${String((err as Error).message)}${promptRollbackError}`)
    throw err
  }
}
