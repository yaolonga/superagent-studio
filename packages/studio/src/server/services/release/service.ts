import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import {
  type ReleaseWorkflowView,
  applyManagedReleaseSection,
  extractManagedReleaseSection,
  normalizeReleaseWorkflow,
  renderReleaseWorkflow,
} from '../../../shared/release-workflow.js'
import {
  type ManagementClient,
  type ProjectMeta,
  management,
  readOverlay,
  readProject,
} from '../../infra/dsh-client.js'
import { PROJECTS, isPortListening } from '../../infra/exec.js'
import { rtExists } from '../../infra/runtime.js'
import { getTemplate } from '../templates.js'
import { writeReleaseProject } from './persistence.js'
import { type DeliveryChange, readPromptSnapshot, syncDeliveryPrompt } from './prompt-sync.js'

export class ReleaseWorkflowConflict extends Error {}
const mutations = new Set<string>()

/** 发布保存与模板应用共用一个项目锁，防止两条入口交错修改提示词。 */
export async function withProfileWorkflowMutation<T>(profile: string, action: () => Promise<T>): Promise<T> {
  if (mutations.has(profile)) throw new ReleaseWorkflowConflict('该项目的工作流正在保存，请完成后重新加载')
  mutations.add(profile)
  try {
    return await action()
  } finally {
    mutations.delete(profile)
  }
}

export function resolveReleaseWorkflow(project: ProjectMeta, templateId = project.templateId ?? null) {
  const branch = project.repository?.branch
  const fallbackBranch = branch && branch !== 'HEAD' ? branch : undefined
  let template: ReturnType<typeof getTemplate> | null = null
  let templateError: string | undefined
  if (templateId) {
    try {
      template = getTemplate(templateId)
    } catch (error) {
      templateError = String((error as Error).message)
    }
  }
  const inherited = template
    ? normalizeReleaseWorkflow(template.releaseWorkflow, template.workflow.baseBranch)
    : null
  const override =
    project.releaseWorkflow == null ? null : normalizeReleaseWorkflow(project.releaseWorkflow, fallbackBranch)
  const effective = override ?? inherited ?? normalizeReleaseWorkflow(undefined, fallbackBranch)
  return {
    override,
    templateId,
    template: inherited,
    effective,
    preview: renderReleaseWorkflow(effective),
    ...(templateError ? { templateError } : {}),
  }
}

function storedState(profile: string) {
  if (!rtExists(posix.join(PROJECTS, profile, 'project.json'))) throw new Error(`项目 ${profile} 不存在`)
  const project = readProject(profile)
  const resolved = resolveReleaseWorkflow(project)
  const revision = createHash('sha256')
    .update(JSON.stringify({ profile, ...resolved }))
    .digest('hex')
  return { project, ...resolved, revision }
}

async function runtimeClient(profile: string): Promise<ManagementClient> {
  const port = readOverlay(profile).port
  if (!port || !isPortListening(port)) throw new Error('请先启动项目服务，再保存并应用发布流程')
  const client = await management(port)
  if (!client) throw new Error('运行时管理 API 不可用，请检查项目服务和面板连接')
  return client
}

async function viewFromState(
  profile: string,
  state: ReturnType<typeof storedState>,
): Promise<ReleaseWorkflowView> {
  let prompt: ReleaseWorkflowView['prompt']
  try {
    const current = await readPromptSnapshot(await runtimeClient(profile))
    prompt = { revision: current.revision, status: 'outdated' }
    try {
      prompt.status =
        (extractManagedReleaseSection(current.config.delivery) ?? '') === state.preview
          ? 'synced'
          : 'outdated'
    } catch (error) {
      prompt.error = String((error as Error).message)
    }
  } catch (error) {
    prompt = { revision: null, status: 'unavailable', error: String((error as Error).message) }
  }
  const { project: _project, ...config } = state
  return { ...config, prompt }
}

export async function getProfileReleaseWorkflow(profile: string): Promise<ReleaseWorkflowView> {
  return viewFromState(profile, storedState(profile))
}

async function restoreReleaseSection(client: ManagementClient, change: DeliveryChange): Promise<void> {
  const before = extractManagedReleaseSection(change.before.config.delivery) ?? ''
  const expected = extractManagedReleaseSection(change.expectedDelivery) ?? ''
  await syncDeliveryPrompt(client, (current) => {
    const actual = extractManagedReleaseSection(current) ?? ''
    if (actual === before) return current
    if (actual !== expected) throw new Error('发布段已被再次修改，未覆盖后续修改；请重新核对运行时提示词')
    return applyManagedReleaseSection(current, before)
  })
}

/** 运行时保存与回读成功后才持久化覆盖项；失败时补偿自己的段，保留其它提示词。 */
export async function saveProfileReleaseWorkflow(
  profile: string,
  input: unknown,
): Promise<ReleaseWorkflowView> {
  return withProfileWorkflowMutation(profile, async () => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('发布流程请求必须是对象')
    const body = input as Record<string, unknown>
    if (
      Object.keys(body).some((key) => key !== 'baseRevision' && key !== 'override') ||
      typeof body.baseRevision !== 'string' ||
      !Object.hasOwn(body, 'override')
    ) {
      throw new Error('发布流程需要 baseRevision 和 override（null 表示继承模板）')
    }
    const initial = storedState(profile)
    if (initial.revision !== body.baseRevision)
      throw new ReleaseWorkflowConflict('发布配置或模板已更新，请重新加载后合并修改')
    if (body.override === null && initial.templateError) {
      throw new Error(`${initial.templateError}；请使用项目独立配置，或重新应用有效模板后再继承`)
    }
    if (body.override === undefined) throw new Error('override 必须是发布配置对象或 null')
    const override = body.override === null ? null : normalizeReleaseWorkflow(body.override)
    const desired = resolveReleaseWorkflow({ ...initial.project, releaseWorkflow: override })
    const client = await runtimeClient(profile)
    let change: DeliveryChange | undefined
    try {
      await syncDeliveryPrompt(
        client,
        (current) => applyManagedReleaseSection(current, desired.preview),
        (written) => {
          change = written
        },
        (actual) => (extractManagedReleaseSection(actual) ?? '') === desired.preview,
      )
      // 等待管理 API 时，其它配置入口仍可更新项目；只写本字段且重新核对工作流版本。
      const latest = storedState(profile)
      if (latest.revision !== initial.revision)
        throw new ReleaseWorkflowConflict('保存期间发布配置或模板已更新，请重新加载后重试')
      writeReleaseProject(profile, { ...latest.project, releaseWorkflow: override })
    } catch (error) {
      if (change) {
        try {
          await restoreReleaseSection(client, change)
        } catch (rollbackError) {
          throw new Error(
            `${String((error as Error).message)}；运行时补偿未完成：${String((rollbackError as Error).message)}`,
          )
        }
      }
      throw error
    }
    return getProfileReleaseWorkflow(profile)
  })
}
