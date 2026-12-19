import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectMeta } from '../../src/server/infra/dsh-client.js'
import type { ProfileEnvironmentDeps } from '../../src/server/services/profile/environment.js'

const state = vi.hoisted(() => ({
  project: {} as ProjectMeta,
  running: false,
  written: [] as Array<{ path: string; text: string }>,
  syncSkills: vi.fn(), syncMcps: vi.fn(), syncPrepare: vi.fn(), applyTemplate: vi.fn(),
  writeEnv: vi.fn(),
}))
vi.mock('../../src/server/infra/dsh-client.js', () => ({
  readProject: () => structuredClone(state.project),
  readOverlay: () => ({ port: 3456 }),
  readLiveSkillEnvFile: async () => '/isolated/skill-env.json',
}))
vi.mock('../../src/server/infra/exec.js', () => ({
  PROJECTS: '/isolated/projects', isPortListening: () => state.running,
}))
vi.mock('../../src/server/infra/runtime.js', () => ({
  rtWriteText: (path: string, text: string) => {
    state.written.push({ path, text })
    state.project = JSON.parse(text)
  },
}))
vi.mock('../../src/server/services/skills/catalog.js', () => ({
  listSkills: () => [{ id: 'skill-one', env: [{ key: 'TOKEN', type: 'secret', required: true }] }],
}))
vi.mock('../../src/server/services/skills/bindings.js', () => ({
  syncProfileSkillsAndEnv: (...args: unknown[]) => state.syncSkills(...args),
}))
vi.mock('../../src/server/services/mcps/definitions.js', () => ({
  listMcps: () => [{ id: 'mcp-one', env: [] }],
}))
vi.mock('../../src/server/services/mcps/bindings.js', () => ({
  syncProfileMcpsAndEnv: (...args: unknown[]) => state.syncMcps(...args),
}))
vi.mock('../../src/server/services/profile-env/runtime.js', () => ({
  writeProfileRuntimeEnv: (...args: unknown[]) => state.writeEnv(...args),
}))
vi.mock('../../src/server/services/workflow-apply.js', () => ({
  applyWorkflowTemplateTransactional: (...args: unknown[]) => state.applyTemplate(...args),
  syncExecutorPrepareRuntime: (...args: unknown[]) => state.syncPrepare(...args),
}))
vi.mock('../../src/server/services/release/service.js', () => ({
  withProfileWorkflowMutation: (_name: string, action: () => Promise<unknown>) => action(),
}))

import {
  applyWorkflowTemplateToProfile, saveProfileMcpsConfig, saveProfileSharedEnv, saveProfileSkillsConfig,
} from '../../src/server/services/profile/environment.js'

function dependencies() {
  return {
    ensureScript: vi.fn(),
    serviceAction: vi.fn<ProfileEnvironmentDeps['serviceAction']>().mockResolvedValue({ ok: true }),
    waitReady: vi.fn(async () => true),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  state.project = { repository: { provider: 'github', baseUrl: 'https://github.com', repo: 'team/app', branch: 'HEAD' },
    executorType: 'dsh', skills: ['skill-one'], mcps: [] }
  state.running = false
  state.written = []
  state.syncSkills.mockResolvedValue({ envChanged: false })
  state.syncMcps.mockResolvedValue({ envChanged: false, overlayChanged: false, mcpJsonChanged: false })
  state.syncPrepare.mockResolvedValue(true)
  state.applyTemplate.mockResolvedValue({ ok: true })
  state.writeEnv.mockReturnValue({ envChanged: true })
})

describe('Profile 技能/MCP 与共享变量保存适配', () => {
  it('停机保存技能记录 pendingExecutorSync，并保留严格依赖与变量引用', async () => {
    const deps = dependencies()
    const input = { skills: ['skill-one'], skillEnvRefs: { 'skill-one': { TOKEN: 'SHARED_TOKEN' } } }
    await saveProfileSkillsConfig('demo', input, deps)
    expect(state.syncSkills).toHaveBeenCalledWith('demo', expect.objectContaining({
      skills: input.skills, skillEnvRefsInput: input.skillEnvRefs, strictDependencies: true, pendingExecutorSync: true,
    }))
    expect(deps.ensureScript).toHaveBeenCalledOnce()
    expect(state.syncPrepare).not.toHaveBeenCalled()
    expect(deps.serviceAction).not.toHaveBeenCalled()
  })

  it('切换执行器同步已有 MCP 配置；restart:false 不隐式重启', async () => {
    state.running = true
    state.project.mcps = ['mcp-one']
    state.project.mcpEnvRefs = { 'mcp-one': { KEY: 'SHARED' } }
    state.syncMcps.mockResolvedValue({ envChanged: true, overlayChanged: true, mcpJsonChanged: true })
    const deps = dependencies()
    const result = await saveProfileSkillsConfig('demo', { skills: ['skill-one'], executorType: 'codex', restart: false }, deps)
    expect(state.syncMcps).toHaveBeenCalledWith('demo', expect.objectContaining({
      mcps: ['mcp-one'], executorType: 'codex', replaceEnv: true, replaceRefs: true,
      mcpEnvRefsInput: state.project.mcpEnvRefs,
    }))
    expect(state.syncPrepare).toHaveBeenCalledWith('demo', deps.ensureScript)
    expect(result.restarted).toBe(false)
    expect(deps.serviceAction).not.toHaveBeenCalled()
  })

  it('运行中 MCP 保存的渲染变化通过重启和就绪检查生效', async () => {
    state.running = true
    state.syncMcps.mockResolvedValue({ envChanged: false, overlayChanged: true, mcpJsonChanged: false })
    const deps = dependencies()
    const result = await saveProfileMcpsConfig('demo', { mcps: ['mcp-one'] }, deps)
    expect(state.syncMcps).toHaveBeenCalledWith('demo', expect.objectContaining({ strictDependencies: true }))
    expect(deps.serviceAction).toHaveBeenCalledWith('demo', 'restart')
    expect(deps.waitReady).toHaveBeenCalledWith('demo', 30_000)
    expect(result.restarted).toBe(true)
  })

  it('技能保存期间用户停止导致重启跳过，不误报重启或等待就绪', async () => {
    state.running = true
    state.syncSkills.mockResolvedValue({ envChanged: true })
    const deps = dependencies()
    deps.serviceAction.mockResolvedValue({ ok: true, skipped: true, output: '项目已明确停止' })
    const result = await saveProfileSkillsConfig('demo', { skills: ['skill-one'] }, deps)
    expect(state.syncSkills).toHaveBeenCalledOnce()
    expect(state.syncPrepare).toHaveBeenCalledWith('demo', deps.ensureScript)
    expect(deps.serviceAction).toHaveBeenCalledWith('demo', 'restart')
    expect(result).toMatchObject({ envChanged: true, restarted: false })
    expect(deps.waitReady).not.toHaveBeenCalled()
  })

  it('MCP 保存期间用户停止导致重启跳过，保留同步结果但不等待就绪', async () => {
    state.running = true
    state.syncMcps.mockResolvedValue({ envChanged: false, overlayChanged: true, mcpJsonChanged: false })
    const deps = dependencies()
    deps.serviceAction.mockResolvedValue({ ok: true, skipped: true })
    const result = await saveProfileMcpsConfig('demo', { mcps: ['mcp-one'] }, deps)
    expect(state.syncMcps).toHaveBeenCalledOnce()
    expect(deps.serviceAction).toHaveBeenCalledWith('demo', 'restart')
    expect(result).toMatchObject({ overlayChanged: true, restarted: false })
    expect(deps.waitReady).not.toHaveBeenCalled()
  })

  it('共享变量保存期间用户停止导致重启跳过，变量仍保存且不误报重启', async () => {
    state.running = true
    const deps = dependencies()
    deps.serviceAction.mockResolvedValue({ ok: true, skipped: true })
    const result = await saveProfileSharedEnv('demo', {
      sharedEnv: [{ key: 'SHARED_TOKEN', type: 'secret', value: 'never-echo' }],
    }, deps)
    expect(state.writeEnv).toHaveBeenCalledWith('demo', expect.objectContaining({ liveSkillEnvFile: '/isolated/skill-env.json' }))
    expect(state.project.sharedEnv?.[0]).toMatchObject({ key: 'SHARED_TOKEN', value: 'never-echo' })
    expect(deps.serviceAction).toHaveBeenCalledWith('demo', 'restart')
    expect(result).toMatchObject({ envChanged: true, restarted: false })
    expect(result.sharedEnv[0]).toMatchObject({ value: '', hasSecret: true })
    expect(deps.waitReady).not.toHaveBeenCalled()
  })

  it('拒绝删除仍被绑定技能引用的共享变量，且不写配置', async () => {
    state.project.sharedEnv = [{ key: 'SHARED_TOKEN', type: 'secret', value: 'preserved' }]
    state.project.skillEnvRefs = { 'skill-one': { TOKEN: 'SHARED_TOKEN' } }
    await expect(saveProfileSharedEnv('demo', { sharedEnv: [] }, dependencies())).rejects.toThrow('取消引用')
    expect(state.written).toHaveLength(0)
    expect(state.writeEnv).not.toHaveBeenCalled()
  })

  it('没有 MCP 时共享变量同步到 manifest/environment 并保留脱敏响应', async () => {
    const deps = dependencies()
    const result = await saveProfileSharedEnv('demo', {
      sharedEnv: [{ key: 'SHARED_TOKEN', type: 'secret', value: 'never-echo' }], restart: false,
    }, deps)
    expect(state.writeEnv).toHaveBeenCalledWith('demo', expect.objectContaining({ sharedEnv: expect.any(Array) }))
    expect(state.written[0].path).toBe('/isolated/projects/demo/project.json')
    expect(result.sharedEnv[0]).toMatchObject({ key: 'SHARED_TOKEN', value: '', hasSecret: true })
  })

  it('模板适配显式转发 applyMcps，服务未启动时先启动再等待就绪', async () => {
    const deps = dependencies()
    await applyWorkflowTemplateToProfile('demo', { templateId: 'custom', applyMcps: true }, deps)
    expect(state.applyTemplate).toHaveBeenCalledWith('demo', { templateId: 'custom', applyMcps: true }, expect.any(Object))
    const actual = state.applyTemplate.mock.calls[0][2]
    await actual.ensureRunningAndReady('demo', 3456)
    expect(deps.serviceAction).toHaveBeenCalledWith('demo', 'start')
    expect(deps.waitReady).toHaveBeenCalledWith('demo', 30_000)
  })

  it.each([
    { result: { ok: true, skipped: true, output: '项目运行意图已变化，跳过过期操作' }, message: '项目运行意图已变化' },
    { result: { ok: true, skipped: true }, message: '服务启动已跳过，请先启动 Profile 后再应用模板' },
  ])('模板启动被跳过时立即返回原因，不继续等待就绪：$message', async ({ result, message }) => {
    const deps = dependencies()
    deps.serviceAction.mockResolvedValue(result)
    state.applyTemplate.mockImplementation(async (name: string, _options: unknown, actual: {
      ensureRunningAndReady: (name: string, port: number) => Promise<void>
    }) => {
      await actual.ensureRunningAndReady(name, 3456)
      return { ok: true }
    })
    await expect(applyWorkflowTemplateToProfile('demo', { templateId: 'custom' }, deps)).rejects.toThrow(message)
    expect(deps.serviceAction).toHaveBeenCalledWith('demo', 'start')
    expect(deps.waitReady).not.toHaveBeenCalled()
  })
})
