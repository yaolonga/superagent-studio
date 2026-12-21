import type { IncomingMessage, ServerResponse } from 'node:http'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResourceRouteContext } from '../src/server/routes/resource-context.js'

const service = vi.hoisted(() => ({
  listSkills: vi.fn(),
  listMcps: vi.fn(),
  saveTemplate: vi.fn(),
  importSkillArchive: vi.fn(),
  saveProfileSkillsConfig: vi.fn(),
  saveProfileMcpsConfig: vi.fn(),
  saveProfileSharedEnv: vi.fn(),
  applyWorkflowTemplateToProfile: vi.fn(),
  getProfileSkillsState: vi.fn(),
  getProfileMcpsState: vi.fn(),
  getProfileSharedEnvState: vi.fn(),
}))

vi.mock('../src/server/services/skills/catalog.js', () => ({
  listSkills: service.listSkills,
  createSkillDir: vi.fn(),
  createSkillScaffold: vi.fn(),
  createSkillWithFiles: vi.fn(),
  deleteSkillEntry: vi.fn(),
  getSkillDetail: vi.fn(),
  readSkillFile: vi.fn(),
  saveSkillFile: vi.fn(),
}))
vi.mock('../src/server/services/skills/bindings.js', () => ({
  checkSkillConflicts: vi.fn(),
  getProfileSkillsState: service.getProfileSkillsState,
}))
vi.mock('../src/server/services/skills/archives.js', () => ({ importSkillArchive: service.importSkillArchive }))
vi.mock('../src/server/services/skills/mutations.js', () => ({ batchDeleteSkills: vi.fn(), deleteSkill: vi.fn() }))
vi.mock('../src/server/services/mcps/definitions.js', () => ({ listMcps: service.listMcps, getMcp: vi.fn() }))
vi.mock('../src/server/services/mcps/bindings.js', () => ({ getProfileMcpsState: service.getProfileMcpsState }))
vi.mock('../src/server/services/mcps/mutations.js', () => ({
  batchDeleteMcps: vi.fn(),
  deleteMcp: vi.fn(),
  importMcpsJson: vi.fn(),
  saveMcp: vi.fn(),
}))
vi.mock('../src/server/services/mcps/probe.js', () => ({ testMcpConnection: vi.fn() }))
vi.mock('../src/server/services/templates.js', () => ({
  ...service,
  batchDeleteTemplates: vi.fn(),
  deleteTemplate: vi.fn(),
  listTemplates: vi.fn(),
}))
vi.mock('../src/server/services/profile.js', () => service)

import { routeProfileResources } from '../src/server/routes/profile-resources.js'
import { routeResourceLibraries } from '../src/server/routes/resource-libraries.js'

function context(method: string, path: string, body: unknown = {}) {
  return {
    req: { method } as IncomingMessage,
    res: {} as ServerResponse,
    url: new URL(path, 'http://isolated.test'),
    readBody: vi.fn().mockResolvedValue(body),
    readRawBody: vi.fn().mockResolvedValue(Buffer.from('isolated upload')),
    json: vi.fn(),
    assertProfileName: vi.fn((value) => value),
  } satisfies ResourceRouteContext
}

beforeEach(() => {
  vi.clearAllMocks()
  service.listSkills.mockReturnValue([{ id: 'skill-a' }])
  service.listMcps.mockReturnValue([{ id: 'mcp-a' }])
})

describe('资源路由装配', () => {
  it('技能库读取返回目录结果，不读取请求体', async () => {
    const request = context('GET', '/api/skills')
    expect(await routeResourceLibraries(request)).toBe(true)
    expect(request.json).toHaveBeenCalledWith(request.res, 200, { skills: [{ id: 'skill-a' }] })
    expect(request.readBody).not.toHaveBeenCalled()
  })

  it('模板保存同时核验技能和 MCP 依赖目录', async () => {
    const body = { id: 'template-a', skills: ['skill-a'], mcps: ['mcp-a'] }
    const request = context('POST', '/api/templates', body)
    service.saveTemplate.mockReturnValue(body)
    expect(await routeResourceLibraries(request)).toBe(true)
    expect(service.saveTemplate).toHaveBeenCalledWith(body, {
      knownSkillIds: ['skill-a'],
      knownMcpIds: ['mcp-a'],
    })
  })

  it('技能上传保留二进制和冲突选项', async () => {
    const request = context(
      'POST',
      '/api/skills/upload?filename=demo.skill&conflictPolicy=rename&newId=demo-v2',
    )
    expect(await routeResourceLibraries(request)).toBe(true)
    expect(service.importSkillArchive).toHaveBeenCalledWith(Buffer.from('isolated upload'), 'demo.skill', {
      conflictPolicy: 'rename',
      newId: 'demo-v2',
    })
    expect(request.readBody).not.toHaveBeenCalled()
  })

  it('非资源路由继续交给原入口处理', async () => {
    const request = context('POST', '/api/provider', { name: 'unchanged' })
    expect(await routeResourceLibraries(request)).toBe(false)
    expect(request.readBody).not.toHaveBeenCalled()
    expect(request.json).not.toHaveBeenCalled()
  })

  it.each(['skills', 'mcps'] as const)('%s 保存使用入口已读取的请求体且独立装配', async (action) => {
    const request = context('POST', `/api/profile/p/${action}`)
    const body = { [action]: ['resource-a'] }
    expect(await routeProfileResources(request, 'p', action, body)).toBe(true)
    const save = action === 'skills' ? service.saveProfileSkillsConfig : service.saveProfileMcpsConfig
    const otherSave = action === 'skills' ? service.saveProfileMcpsConfig : service.saveProfileSkillsConfig
    expect(save).toHaveBeenCalledWith('p', body)
    expect(otherSave).not.toHaveBeenCalled()
    expect(request.readBody).not.toHaveBeenCalled()
  })

  it('共享变量 PUT 读取实际请求体，不使用 POST 默认空对象', async () => {
    const body = { sharedEnv: [{ key: 'TOKEN', type: 'secret', value: 'test-only' }] }
    const request = context('PUT', '/api/profile/p/shared-env', body)
    expect(await routeProfileResources(request, 'p', 'shared-env', {})).toBe(true)
    expect(request.readBody).toHaveBeenCalledTimes(1)
    expect(service.saveProfileSharedEnv).toHaveBeenCalledWith('p', body)
  })

  it('模板应用仅接受 POST', async () => {
    const request = context('GET', '/api/profile/p/apply-template')
    expect(await routeProfileResources(request, 'p', 'apply-template', {})).toBe(false)
    expect(service.applyWorkflowTemplateToProfile).not.toHaveBeenCalled()
  })
})
