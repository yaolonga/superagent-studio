import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectMeta } from '../../src/server/infra/dsh-client.js'
import {
  applyManagedReleaseSection,
  extractManagedReleaseSection,
  normalizeReleaseWorkflow,
  renderReleaseWorkflow,
} from '../../src/shared/release-workflow.js'
import type { WorkflowTemplate } from '../../src/shared/types.js'

// 所有运行时、磁盘和服务均为内存模拟，不访问真实项目或启动 Agent。
const memory = vi.hoisted(() => ({
  project: {} as ProjectMeta,
  template: {} as WorkflowTemplate,
  prompts: { revision: 1, config: {} as Record<string, any> },
  settings: {} as any,
  failMcp: false,
  failWrite: false,
  ignorePromptWrite: false,
  concurrentDelivery: false,
  concurrentRoute: false,
  templateChanged: false,
}))
vi.mock('../../src/server/infra/exec.js', () => ({
  PROJECTS: '/isolated/projects',
  PATHS: { bin: '/isolated/bin' },
  isPortListening: () => true,
}))
vi.mock('../../src/server/infra/runtime.js', () => ({ rtWriteText: vi.fn(), rtExists: () => true }))
vi.mock('../../src/server/services/local-agents/index.js', () => ({
  requireProfileExecutor: (id: string) => id === 'claude-code'
    ? { skillDirectory: '.claude/skills', mcp: 'workspace-json' }
    : { skillDirectory: '.agents/skills', mcp: 'dsh-overlay' },
}))
vi.mock('../../src/server/infra/dsh-client.js', () => ({
  readProject: () => structuredClone(memory.project),
  readOverlay: () => ({ port: 12345 }),
  management: async () => ({
    base: 'http://isolated',
    cookie: 'test',
    token: 'test',
    get: async (path: string) =>
      path === 'prompts' ? { current: structuredClone(memory.prompts) } : structuredClone(memory.settings),
  }),
}))
vi.mock('../../src/server/services/release/persistence.js', () => ({
  writeReleaseProject: (_name: string, project: ProjectMeta) => {
    if (memory.failWrite) {
      memory.failWrite = false
      throw new Error('隔离磁盘失败')
    }
    memory.project = structuredClone(project)
  },
}))
vi.mock('../../src/server/services/templates.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/server/services/templates.js')>()),
  getTemplate: () => structuredClone(memory.template),
}))
vi.mock('../../src/server/services/skills/catalog.js', () => ({ listSkills: () => [] }))
vi.mock('../../src/server/services/skills/bindings.js', () => ({
  syncProfileSkillsAndEnv: async (_name: string, options: any) => {
    memory.project = { ...memory.project, templateId: options.templateId, skills: options.skills }
  },
}))
vi.mock('../../src/server/services/mcps/definitions.js', () => ({ listMcps: () => [] }))
vi.mock('../../src/server/services/mcps/bindings.js', () => ({
  syncProfileMcpsAndEnv: async () => {
    if (memory.failMcp) {
      memory.failMcp = false
      memory.project.alias = '并发更新的别名'
      memory.prompts.config.communication = '并发更新的沟通要求'
      if (memory.concurrentDelivery) memory.prompts.config.delivery += '\n人工并发追加'
      if (memory.concurrentRoute) {
        const executor = memory.settings.blocks.executor
        executor.value.routing.defaultTargetId = 'builtin-dsh'
        executor.revision++
      }
      throw new Error('隔离 MCP 失败')
    }
    if (memory.templateChanged)
      memory.template.releaseWorkflow = normalizeReleaseWorkflow({
        enabled: true,
        releaseBranch: 'production',
      })
    return {}
  },
}))

import { withProfileWorkflowMutation } from '../../src/server/services/release/service.js'
import { applyManagedDeliverySection } from '../../src/server/services/templates.js'
import { applyWorkflowTemplateTransactional, syncExecutorPrepareRuntime } from '../../src/server/services/workflow-apply.js'

const deps = { ensureScript: () => {}, ensureRunningAndReady: async () => {} }
const apply = (templateId: string | null = 'custom') =>
  applyWorkflowTemplateTransactional('demo', { templateId }, deps)
const originalDelivery = '人工交付要求：保留这一段'
const remoteRouting = {
  schemaVersion: 1,
  defaultTargetId: 'remote-codex',
  targets: [
    { id: 'builtin-dsh', kind: 'embedded-dsh', strategy: { kind: 'fixed' } },
    { id: 'remote-codex', kind: 'hosted-agent', providerId: 'codex', nodeId: 'win-01',
      strategy: { kind: 'natural-language', instruction: '优先处理后端任务' } },
  ],
  rules: [{ id: 'rule', priority: 20, match: { sources: ['feishu'] }, targetId: 'remote-codex' }],
}

beforeEach(() => {
  memory.project = {
    alias: '原始别名',
    repository: { provider: 'gitea', baseUrl: 'https://git.invalid', repo: 'team/demo', branch: 'dev' },
  }
  memory.template = {
    id: 'custom',
    name: '项目模板',
    description: '',
    workflow: { baseBranch: 'dev', branchPrefix: 'feature', linkNodeModules: false },
    executorDefaults: { reviewGate: true },
    promptOverrides: { delivery: '日常开发必须合入 {{baseBranch}}' },
    skills: [],
    mcps: [],
    releaseWorkflow: normalizeReleaseWorkflow({ enabled: true, checkCommands: ['npm test'] }),
  }
  memory.prompts = {
    revision: 1,
    config: {
      delivery: originalDelivery,
      scope: '保持范围',
      communication: '原始沟通要求',
      skills: {},
      overrides: { 'runtime/shared': { text: '用户手工覆盖' } },
    },
  }
  memory.settings = {
    blocks: { executor: { revision: 1, value: { prepare: '旧 prepare', reviewGate: false, routing: structuredClone(remoteRouting) } } },
    sources: [{ id: 'github', revision: 1, value: { config: { baseBranch: 'dev', provider: 'gitea' } } }],
  }
  memory.failMcp =
    memory.failWrite =
    memory.ignorePromptWrite =
    memory.concurrentDelivery =
    memory.concurrentRoute =
    memory.templateChanged =
      false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options: RequestInit) => {
      const body = JSON.parse(String(options.body))
      if (url.endsWith('/prompts')) {
        if (body.baseRevision !== memory.prompts.revision) return new Response('{}', { status: 409 })
        if (!memory.ignorePromptWrite)
          memory.prompts = { revision: memory.prompts.revision + 1, config: body.config }
      } else if (url.endsWith('/settings/executor')) {
        if ('driver' in body.value || 'nodeId' in body.value) return new Response('{}', { status: 400 })
        if (body.revision !== memory.settings.blocks.executor.revision) return new Response('{}', { status: 409 })
        memory.settings.blocks.executor = {
          revision: memory.settings.blocks.executor.revision + 1,
          value: body.value,
        }
      } else throw new Error(`未预期请求 ${url}`)
      return new Response('{}', { status: 200 })
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

describe('模板应用与发布提示词集成', () => {
  it('应用模板自动注入继承发布规则，并保留手工正文及其他提示词字段', async () => {
    await expect(apply()).resolves.toMatchObject({ ok: true, deliveryApplied: true })
    const delivery = memory.prompts.config.delivery
    expect(delivery).toContain(originalDelivery)
    expect(delivery).toContain('日常开发必须合入 dev')
    expect(delivery).not.toContain('{{baseBranch}}')
    expect(extractManagedReleaseSection(delivery)).toBe(
      renderReleaseWorkflow(memory.template.releaseWorkflow!),
    )
    expect(memory.prompts.config.overrides['runtime/shared'].text).toBe('用户手工覆盖')
    expect(memory.project.templateId).toBe('custom')
    expect(memory.project.releaseWorkflow).toBeUndefined()
    expect(memory.settings.blocks.executor.value.prepare).toContain('https://git.invalid/team/demo.git')
    expect(memory.settings.blocks.executor.value.prepare).not.toContain('https://github.com/')
    expect(memory.project.repository?.branch).toBe('dev')
  })

  it('切换模板保留项目显式覆盖，重复应用不重复追加发布段', async () => {
    const override = normalizeReleaseWorkflow({
      enabled: true,
      releaseBranch: 'production',
      mergeMode: 'manual',
    })
    memory.project.releaseWorkflow = override
    await apply()
    const first = memory.prompts.config.delivery
    await apply()
    expect(memory.prompts.config.delivery).toBe(first)
    expect(extractManagedReleaseSection(first)).toBe(renderReleaseWorkflow(override))
    expect(memory.project.releaseWorkflow).toEqual(override)
  })

  it('清除模板时移除继承发布段，保留手工内容；显式覆盖仍可独立存在', async () => {
    await apply()
    await apply(null)
    expect(extractManagedReleaseSection(memory.prompts.config.delivery)).toBeNull()
    expect(memory.prompts.config.delivery).toContain(originalDelivery)
    memory.project.releaseWorkflow = normalizeReleaseWorkflow({ enabled: true })
    await apply(null)
    expect(extractManagedReleaseSection(memory.prompts.config.delivery)).toContain('发布流程规则')
  })

  it('下游失败恢复原提示词及模板，保留并发更新的其它项目和提示词字段', async () => {
    memory.failMcp = true
    await expect(apply()).rejects.toThrow('隔离 MCP 失败')
    expect(memory.prompts.config.delivery).toBe(originalDelivery)
    expect(memory.prompts.config.communication).toBe('并发更新的沟通要求')
    expect(memory.project.templateId).toBeNull()
    expect(memory.project.alias).toBe('并发更新的别名')
    expect(memory.settings.blocks.executor.value.prepare).toBe('旧 prepare')
    expect(memory.project.repository?.branch).toBe('dev')
  })

  it('存在后续人工正文追加时只恢复本次 managed 段，旧禁用项目不残留新发布规则', async () => {
    memory.failMcp = true
    memory.concurrentDelivery = true
    await expect(apply()).rejects.toThrow('隔离 MCP 失败')
    expect(memory.prompts.config.delivery).toContain('人工并发追加')
    expect(memory.prompts.config.delivery).toContain(originalDelivery)
    expect(extractManagedReleaseSection(memory.prompts.config.delivery)).toBeNull()
  })

  it('HTTP成功但运行时实际未保存时拒绝成功并恢复配置', async () => {
    memory.ignorePromptWrite = true
    await expect(apply()).rejects.toThrow('回读')
    expect(memory.project.templateId).toBeNull()
    expect(memory.prompts.config.delivery).toBe(originalDelivery)
    expect(memory.settings.blocks.executor.value.prepare).toBe('旧 prepare')
  })

  it('持久化失败时补偿运行时发布段及模板配置', async () => {
    memory.failWrite = true
    await expect(apply()).rejects.toThrow('隔离磁盘失败')
    expect(memory.project.templateId).toBeNull()
    expect(memory.prompts.config.delivery).toBe(originalDelivery)
  })

  it('应用期间模板发布规则变化时拒绝保存过时规则', async () => {
    memory.templateChanged = true
    await expect(apply()).rejects.toThrow('发布配置或模板已更新')
    expect(memory.project.templateId).toBeNull()
    expect(memory.prompts.config.delivery).toBe(originalDelivery)
  })

  it('发布保存与模板应用共用项目锁，其他项目不受阻塞', async () => {
    await withProfileWorkflowMutation('demo', async () => {
      await expect(apply()).rejects.toThrow('工作流正在保存')
      await expect(withProfileWorkflowMutation('another', async () => 1)).resolves.toBe(1)
    })
    await expect(apply()).resolves.toMatchObject({ ok: true })
  })

  it('旧禁用模板会清理发布段而不会把可选发布功能自动打开', async () => {
    memory.prompts.config.delivery = applyManagedReleaseSection(
      applyManagedDeliverySection(originalDelivery, '旧开发约束'),
      '旧发布段',
    )
    memory.template.releaseWorkflow = undefined
    await apply()
    expect(extractManagedReleaseSection(memory.prompts.config.delivery)).toBeNull()
    expect(memory.prompts.config.delivery).toContain(originalDelivery)
  })

  it('模板和工作区挂载同步保留远端默认目标与路由策略', async () => {
    memory.project.executorType = 'claude-code'
    await apply()
    expect(memory.settings.blocks.executor.value.routing).toEqual(remoteRouting)
    expect(memory.settings.blocks.executor.value.prepare).toContain("--skill-dir '.claude/skills' --mcp-layout 'workspace-json'")
    memory.project.executorType = 'dsh'
    await syncExecutorPrepareRuntime('demo', deps.ensureScript)
    expect(memory.settings.blocks.executor.value.routing).toEqual(remoteRouting)
    expect(memory.settings.blocks.executor.value.prepare).toContain("--skill-dir '.agents/skills' --mcp-layout 'dsh-overlay'")
    const revision = memory.settings.blocks.executor.revision
    await syncExecutorPrepareRuntime('demo', deps.ensureScript)
    expect(memory.settings.blocks.executor.revision).toBe(revision)
  })

  it('下游失败仅补偿模板更新过的字段，保留操作期间选择的新默认目标', async () => {
    memory.failMcp = true
    memory.concurrentRoute = true
    await expect(apply()).rejects.toThrow('隔离 MCP 失败')
    expect(memory.settings.blocks.executor.value).toEqual({
      prepare: '旧 prepare', reviewGate: false, routing: { ...remoteRouting, defaultTargetId: 'builtin-dsh' },
    })
  })
})
