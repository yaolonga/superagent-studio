import { describe, expect, it } from 'vitest'
import { validateNewProjectStep, type NewProjectValidationInput } from '@web/pages/new-profile/validation'

const validInput: NewProjectValidationInput = {
  name: 'demo-app',
  port: '3095',
  repo: 'org/demo-app',
  repositoryProvider: 'github',
  repositoryBaseUrl: 'https://github.com',
  hasMatchingGiteaIdentity: false,
  allow: 'alice',
  branch: '',
  modelMode: 'inherit',
  provider: '',
  model: '',
  existingProfiles: [
    {
      name: 'alpha',
      port: 3090,
      repo: 'org/alpha',
      repository: { provider: 'github', baseUrl: 'https://github.com', repo: 'org/alpha', branch: 'dev' },
    },
  ],
}

describe('创建项目分步校验', () => {
  it('基本信息步骤拦截空值、格式错误与冲突', () => {
    const empty = validateNewProjectStep(0, { ...validInput, name: '', port: '', repo: '', allow: '' })
    expect(empty.name).toBeTruthy()
    expect(empty.port).toBeTruthy()
    expect(empty.repo).toBeTruthy()
    expect(empty.allow).toBeTruthy()

    const invalid = validateNewProjectStep(0, {
      ...validInput,
      name: 'Bad_Name',
      port: '80',
      repo: 'not-a-repo',
      allow: 'bad name',
      branch: 'feat..bad',
    })
    expect(invalid.name).toBeTruthy()
    expect(invalid.port).toBeTruthy()
    expect(invalid.repo).toBeTruthy()
    expect(invalid.allow).toBeTruthy()
    expect(invalid.branch).toBeTruthy()

    const conflict = validateNewProjectStep(0, {
      ...validInput,
      name: 'alpha',
      port: '3090',
      repo: 'ORG/ALPHA',
    })
    expect(conflict.name).toContain('已存在')
    expect(conflict.port).toContain('已被')
    expect(conflict.repo).toContain('已被')

    const giteaMissing = validateNewProjectStep(0, {
      ...validInput,
      repositoryProvider: 'gitea',
      repositoryBaseUrl: 'https://gitea.example.test',
      hasMatchingGiteaIdentity: false,
    })
    expect(giteaMissing.giteaIdentity).toBeTruthy()
  })

  it('合法基本信息通过；模型仅在单独指定时校验；可选步骤不校验', () => {
    expect(validateNewProjectStep(0, validInput)).toEqual({})
    expect(validateNewProjectStep(1, validInput)).toEqual({})
    expect(validateNewProjectStep(2, validInput)).toEqual({})
    const customModel = validateNewProjectStep(2, { ...validInput, modelMode: 'custom' })
    expect(customModel.provider).toBeTruthy()
    expect(customModel.model).toBeTruthy()
    expect(validateNewProjectStep(2, { ...validInput, modelMode: 'custom', provider: 'p1', model: 'm1' })).toEqual({})
    expect(validateNewProjectStep(3, validInput)).toEqual({})
    expect(validateNewProjectStep(4, validInput)).toEqual({})
  })
})
