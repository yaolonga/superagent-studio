import type { ProfileSummary } from '@shared/types'

export type NewProjectField = 'name' | 'port' | 'repo' | 'giteaIdentity' | 'allow' | 'branch' | 'provider' | 'model'
export type NewProjectErrors = Partial<Record<NewProjectField, string>>

export interface NewProjectValidationInput {
  name: string
  port: string
  repo: string
  repositoryProvider: 'github' | 'gitea'
  repositoryBaseUrl: string
  hasMatchingGiteaIdentity: boolean
  allow: string
  branch: string
  modelMode: 'inherit' | 'custom'
  provider: string
  model: string
  existingProfiles?: Pick<ProfileSummary, 'name' | 'port' | 'repository' | 'repo'>[]
}

const normalizeBaseUrl = (value: string) => value.trim().replace(/\/+$/, '').toLowerCase()

export function validateNewProjectStep(step: number, input: NewProjectValidationInput): NewProjectErrors {
  const errors: NewProjectErrors = {}
  const profiles = input.existingProfiles ?? []

  if (step === 0) {
    const name = input.name.trim()
    if (!name) {
      errors.name = '请填写项目 ID（英文小写字母开头）'
    } else if (!/^[a-z][a-z0-9-]{0,127}$/.test(name)) {
      errors.name = '须以小写字母开头，仅含小写字母、数字和横线，最多 128 位'
    } else if (profiles.some((p) => p.name === name)) {
      errors.name = `项目 ID「${name}」已存在，请换一个名称`
    }

    const rawPort = input.port.trim()
    const portNum = Number(rawPort)
    if (!rawPort || !/^\d+$/.test(rawPort) || !Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) {
      errors.port = '端口须为 1024–65535 之间的整数'
    } else {
      const owner = profiles.find((p) => Number(p.port) === portNum)
      if (owner) errors.port = `端口 ${portNum} 已被「${owner.name}」使用，请换一个`
    }

    const repo = input.repo.trim()
    if (!repo) {
      errors.repo = '请填写代码仓库（格式：owner/name）'
    } else if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      errors.repo = '仓库格式须为 owner/name'
    } else {
      const baseUrl = normalizeBaseUrl(input.repositoryBaseUrl)
      const owner = profiles.find((p) => {
        const ref = p.repository
        if (ref?.repo) {
          return (
            ref.provider === input.repositoryProvider &&
            normalizeBaseUrl(ref.baseUrl) === baseUrl &&
            ref.repo.toLowerCase() === repo.toLowerCase()
          )
        }
        return input.repositoryProvider === 'github' && p.repo?.toLowerCase() === repo.toLowerCase()
      })
      if (owner) errors.repo = `仓库 ${repo} 已被「${owner.name}」绑定，一个仓库只能对应一个项目`
    }

    if (input.repositoryProvider === 'gitea' && !input.hasMatchingGiteaIdentity) {
      errors.giteaIdentity = '请先选择或配置匹配的 Gitea 身份'
    }

    const allow = input.allow.trim()
    if (!allow) {
      errors.allow = '请明确填写允许名单账号（不会自动使用仓库组织名）'
    } else if (!/^[A-Za-z0-9._-]+$/.test(allow)) {
      errors.allow = '仅支持字母、数字、点、下划线和横线'
    }

    const branch = input.branch.trim()
    if (branch && (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..'))) {
      errors.branch = '分支名格式不合法'
    }
    return errors
  }

  // 步骤 2（模型）：只有选择「单独指定」时校验 provider 和 model。
  if (step === 2 && input.modelMode === 'custom') {
    if (!input.provider.trim()) errors.provider = '请选择模型提供商'
    if (!input.model.trim()) errors.model = '请选择或填写模型 ID'
    return errors
  }

  // 步骤 1（插件）、步骤 3（消息来源，可选）、步骤 4（技能与环境，可选）不在「下一步」阻断。
  return errors
}

export function firstErrorMessage(errors: NewProjectErrors): string | undefined {
  return Object.values(errors).find((msg): msg is string => Boolean(msg))
}
