import { posix } from 'node:path'
import { SOURCE_BY_ID } from '../../../shared/sources.js'
import { listDir, management, readOverlay, readProject } from '../../infra/dsh-client.js'
import { PATHS, PROFILES, PROJECTS, isPortListening } from '../../infra/exec.js'
import { rtExists, rtReadText, rtWriteText } from '../../infra/runtime.js'
import { getSourceStrategy } from '../sources/registry.js'
import { repositoryKey } from './normalize.js'
import { readRepositoryRef } from './profile.js'
import { normalizeRepositoryRef, requireRepositoryStrategy } from './registry.js'

export interface RepositoryMigrationSelection {
  copyAlias?: boolean
  copyAllow?: boolean
  copyPlugins?: boolean
  copyModel?: boolean
  copyRepositoryOptions?: boolean
  copyPolicyRules?: boolean
  sourceIds?: string[]
}

export interface RepositoryMigrationInput extends RepositoryMigrationSelection {
  name: string
  port: number
  repo: string
  branch?: string
  repository: {
    provider: 'github' | 'gitea'
    baseUrl?: string
    identityRef?: string | null
  }
}

export function previewRepositoryMigration(sourceName: string, input: RepositoryMigrationInput) {
  const sourceProject = readProject(sourceName)
  const sourceRepository = readRepositoryRef(sourceProject)
  if (!sourceRepository) throw new Error(`${sourceName} 没有可迁移的代码库元数据`)
  const target = normalizeRepositoryRef({
    provider: input.repository?.provider,
    baseUrl: input.repository?.baseUrl,
    repo: input.repo,
    branch: input.branch,
    identityRef: input.repository?.identityRef,
  })
  const strategy = requireRepositoryStrategy(target.provider)
  const targetKey = repositoryKey(target.provider, target.baseUrl, target.repo)
  const repoOwners = listDir(PROJECTS)
    .filter((entry) => entry.isDirectory())
    .filter((entry) => {
      const repository = readRepositoryRef(readProject(entry.name))
      return (
        repository && repositoryKey(repository.provider, repository.baseUrl, repository.repo) === targetKey
      )
    })
    .map((entry) => entry.name)
  const nameExists = rtExists(posix.join(PROFILES, input.name)) || rtExists(posix.join(PROJECTS, input.name))
  const portOwners = listDir(PROJECTS)
    .filter((entry) => entry.isDirectory())
    .filter((entry) => readOverlay(entry.name).port === Number(input.port))
    .map((entry) => entry.name)
  const sourcePort = readOverlay(sourceName).port
  return {
    source: {
      name: sourceName,
      provider: sourceRepository.provider,
      baseUrl: sourceRepository.baseUrl,
      repo: sourceRepository.repo,
      clone: sourceProject.clone ?? null,
      port: sourcePort ?? null,
    },
    target: { ...target, clone: posix.join(PROJECTS, input.name, 'repo'), title: strategy.title },
    conflicts: {
      name: nameExists,
      nameFormat: !/^[a-z][a-z0-9-]*$/.test(input.name),
      port: portOwners,
      portRange:
        !Number.isInteger(Number(input.port)) || Number(input.port) < 1024 || Number(input.port) > 65535,
      repository: repoOwners,
      portListening: Number.isInteger(Number(input.port)) && isPortListening(Number(input.port)),
    },
    copyable: {
      alias: Boolean(sourceProject.alias),
      allow: Boolean(sourceProject.allow),
      plugins: Array.isArray(sourceProject.plugins) ? sourceProject.plugins.length : 0,
      model: Boolean(sourceProject.model?.provider),
      repositoryOptions: Boolean(sourcePort),
      policyRules: Boolean(sourcePort),
      sourceIds: ['feishu', 'dingtalk'],
    },
    preserved: ['旧实例', '旧 clone', '会话历史', '工作区登记'],
  }
}

async function putSettings(
  client: NonNullable<Awaited<ReturnType<typeof management>>>,
  key: string,
  value: unknown,
  revision: number,
) {
  const response = await fetch(`${client.base}/orchestrator/api/settings/${key}`, {
    method: 'PUT',
    headers: {
      'x-orchestrator-request': '1',
      origin: client.base,
      cookie: client.cookie,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ value, revision }),
    signal: AbortSignal.timeout(15_000),
  })
  const body = (await response.json().catch(() => ({}))) as any
  if (!response.ok) throw new Error(body.error ?? `保存 ${key} 失败（HTTP ${response.status}）`)
}

/** 把明确勾选的配置复制到新实例，不搬运会话、工作区或旧 clone。 */
export async function applyRepositoryMigration(
  sourceName: string,
  targetName: string,
  selection: RepositoryMigrationSelection,
): Promise<boolean> {
  const sourcePort = readOverlay(sourceName).port
  const targetPort = readOverlay(targetName).port
  const sourceClient = sourcePort ? await management(sourcePort) : undefined
  const targetClient = targetPort ? await management(targetPort) : undefined
  if (!sourceClient || !targetClient) throw new Error('迁移前后实例的管理 API 都必须可用')
  const [sourceSettings, targetSettings] = await Promise.all([
    sourceClient.get('settings'),
    targetClient.get('settings'),
  ])
  const sourceOverlay = readOverlay(sourceName)
  const sourceProject = readProject(sourceName)
  const targetOverlayPath = posix.join(PROJECTS, targetName, 'machine.patch.yml')
  let overlayChanged = false

  const sourceIds = [
    ...new Set((selection.sourceIds ?? []).filter((id) => id === 'feishu' || id === 'dingtalk')),
  ]
  for (const id of sourceIds) {
    const from = (sourceSettings.sources ?? []).find(
      (item: any) => item.id === id && item.installed !== false,
    )
    const to = (targetSettings.sources ?? []).find((item: any) => item.id === id && item.installed !== false)
    if (!from || !to) throw new Error(`${id} Source 未同时安装在两个实例中`)
    if (sourceOverlay.sources?.[id]) {
      const strategy = getSourceStrategy(id)
      const incomingScope = strategy?.extractConfigScope(from.value?.config)
      if (incomingScope) {
        const others = listDir(PROJECTS)
          .filter((e) => e.isDirectory() && e.name !== targetName)
          .map((e) => e.name)
        for (const other of others) {
          const otherOverlay = readOverlay(other)
          const otherProject = readProject(other)
          if (!(otherOverlay.sources?.[id] ?? Boolean((otherProject as any)[id]))) continue
          const otherScope = strategy!.extractConflictScope(otherProject)
          const overlapChat = incomingScope.chatIds.find((c) => otherScope.chatIds.includes(c))
          if (overlapChat) {
            throw new Error(`无法迁移 ${strategy!.descriptor.label}：群 ${overlapChat} 仍被 ${other} 占用`)
          }
          if (incomingScope.directMessages && otherScope.directMessages) {
            throw new Error(`无法迁移 ${strategy!.descriptor.label}：私聊仍被 ${other} 占用`)
          }
          if (incomingScope.broad && (otherScope.broad || otherScope.chatIds.length)) {
            throw new Error(`无法迁移 ${strategy!.descriptor.label}：「所有群 @」与 ${other} 的接收范围冲突`)
          }
        }
      }
    }
  }

  if (selection.copyRepositoryOptions) {
    const from = (sourceSettings.sources ?? []).find((item: any) => item.id === 'github')
    const to = (targetSettings.sources ?? []).find((item: any) => item.id === 'github')
    if (!from || !to) throw new Error('代码库 Source 未安装，无法复制观察选项')
    const fields = [
      'pollSeconds',
      'failuresBeforeError',
      'observeIssues',
      'observePulls',
      'observeComments',
      'observeCi',
    ]
    const config = { ...(to.value?.config ?? {}) }
    for (const field of fields)
      if (from.value?.config?.[field] !== undefined) config[field] = from.value.config[field]
    await putSettings(targetClient, 'source:github', { ...to.value, config }, to.revision)
  }

  const refreshTarget = async () => {
    const freshClient = await management(targetPort!)
    if (!freshClient) throw new Error('迁移目标实例的管理 API 暂不可用')
    return { client: freshClient, settings: await freshClient.get('settings') }
  }

  for (const id of sourceIds) {
    const from = (sourceSettings.sources ?? []).find(
      (item: any) => item.id === id && item.installed !== false,
    )
    const { client: freshClient, settings: freshSettings } = await refreshTarget()
    const to = (freshSettings.sources ?? []).find((item: any) => item.id === id && item.installed !== false)
    if (!from || !to) throw new Error(`${id} Source 未同时安装在两个实例中`)
    await putSettings(freshClient, `source:${id}`, from.value, to.revision)
    if (sourceOverlay.sources?.[id]) {
      const overlayId = SOURCE_BY_ID[id as keyof typeof SOURCE_BY_ID].overlayId
      let overlay = rtReadText(targetOverlayPath)
      if (!overlay.includes(`- id: ${overlayId}`)) {
        overlay = `${overlay.trimEnd()}\n- id: ${overlayId}\n  disabled: false\n`
        rtWriteText(targetOverlayPath, overlay)
        overlayChanged = true
      }
    }
    if ((sourceProject as any)[id] !== undefined) {
      const targetProject = readProject(targetName)
      rtWriteText(
        posix.join(PROJECTS, targetName, 'project.json'),
        `${JSON.stringify({ ...targetProject, [id]: (sourceProject as any)[id] }, null, 2)}\n`,
      )
    }
  }

  if (selection.copyPolicyRules || sourceIds.length) {
    const oldPolicy = sourceSettings.blocks?.policy
    const { client: freshClient, settings: freshSettings } = await refreshTarget()
    const newPolicy = freshSettings.blocks?.policy
    if (!oldPolicy || !newPolicy) throw new Error('Policy 配置块不可用，无法迁移选定策略')
    const policy = JSON.parse(JSON.stringify(newPolicy.value ?? {}))
    const original = oldPolicy.value ?? {}
    if (selection.copyPolicyRules && Array.isArray(original.rules)) policy.rules = original.rules
    if (sourceIds.length) {
      policy.sources ??= {}
      for (const id of sourceIds) {
        if (original.sources?.[id] !== undefined) policy.sources[id] = original.sources[id]
      }
    }
    await putSettings(freshClient, 'policy', policy, newPolicy.revision)
  }
  return overlayChanged
}
