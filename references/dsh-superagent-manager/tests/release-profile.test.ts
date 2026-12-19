import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectMeta } from '../src/server/infra/dsh-client.js'
import {
  ReleaseWorkflowConflict,
  getProfileReleaseWorkflow,
  resolveReleaseWorkflow,
  saveProfileReleaseWorkflow,
} from '../src/server/services/release/service.js'
import {
  applyManagedReleaseSection,
  extractManagedReleaseSection,
  normalizeReleaseWorkflow,
  renderReleaseWorkflow,
} from '../src/shared/release-workflow.js'
import type { WorkflowTemplate } from '../src/shared/types.js'

type PromptConfig = Record<string, unknown> & { delivery: string }
type PromptPut = { baseRevision: number; config: PromptConfig }
const memory = vi.hoisted(() => ({
  project: {} as ProjectMeta,
  template: null as WorkflowTemplate | null,
  online: true,
  clientAvailable: true,
  exists: true,
  prompts: { revision: 1, config: { delivery: '' } as PromptConfig },
  puts: [] as PromptPut[],
  writes: [] as Array<{ file: string; text: string }>,
  onPut: undefined as
    | ((body: PromptPut, index: number) => Response | undefined | Promise<Response | undefined>)
    | undefined,
  afterPut: undefined as (() => void) | undefined,
  onMetadataWrite: undefined as (() => void) | undefined,
}))

vi.mock('../src/server/infra/exec.js', () => ({
  PROJECTS: '/TEST/projects',
  isPortListening: () => memory.online,
}))
vi.mock('../src/server/infra/dsh-client.js', () => ({
  readProject: () => structuredClone(memory.project),
  readOverlay: () => ({ port: 12345 }),
  management: async () =>
    memory.clientAvailable
      ? {
          base: 'http://127.0.0.1:12345',
          cookie: 'TEST_COOKIE',
          get: async (resource: string) => {
            if (resource !== 'prompts') throw new Error(`未预期资源：${resource}`)
            return { current: structuredClone(memory.prompts) }
          },
        }
      : null,
}))
vi.mock('../src/server/infra/runtime.js', () => ({
  rtExists: () => memory.exists,
}))
vi.mock('../src/server/services/release/persistence.js', () => ({
  writeReleaseProject: (profile: string, project: ProjectMeta) => {
    memory.onMetadataWrite?.()
    memory.writes.push({ file: `/TEST/projects/${profile}/project.json`, text: JSON.stringify(project) })
    memory.project = structuredClone(project)
  },
}))
vi.mock('../src/server/services/templates.js', () => ({
  getTemplate: (id: string) => {
    if (memory.template?.id !== id) throw new Error(`工作流模板 ${id} 不存在`)
    return structuredClone(memory.template)
  },
}))

const enabled = () => normalizeReleaseWorkflow({ enabled: true, checkCommands: ['npm test'] })
const disabled = () => normalizeReleaseWorkflow({ enabled: false })
const template = (): WorkflowTemplate => ({
  id: 'gitflow',
  name: '测试模板',
  description: '',
  workflow: { baseBranch: 'dev', branchPrefix: 'feature', linkNodeModules: false },
  executorDefaults: { reviewGate: true },
  promptOverrides: { delivery: '开发规则' },
  skills: [],
  releaseWorkflow: enabled(),
})
const snapshotRevision = async () => (await getProfileReleaseWorkflow('demo')).revision

beforeEach(() => {
  memory.project = { repository: { provider: 'github', baseUrl: 'https://github.com', repo: 'test/repo', branch: 'dev' }, alias: '保留别名' }
  memory.template = null
  memory.online = true
  memory.clientAvailable = true
  memory.exists = true
  memory.prompts = {
    revision: 7,
    config: { delivery: '手工交付正文\n', work: '原工作提示词', orchestrator: '原编排提示词' },
  }
  memory.puts = []
  memory.writes = []
  memory.onPut = undefined
  memory.afterPut = undefined
  memory.onMetadataWrite = undefined
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('http://127.0.0.1:12345/orchestrator/api/prompts')
      expect(init?.method).toBe('PUT')
      expect(init?.headers).toMatchObject({ 'x-orchestrator-request': '1', cookie: 'TEST_COOKIE' })
      const body = JSON.parse(String(init?.body)) as PromptPut
      const index = memory.puts.push(body) - 1
      const intercepted = await memory.onPut?.(body, index)
      if (intercepted) return intercepted
      if (body.baseRevision !== memory.prompts.revision)
        return Response.json({ error: '版本冲突' }, { status: 409 })
      memory.prompts = { revision: memory.prompts.revision + 1, config: structuredClone(body.config) }
      memory.afterPut?.()
      return Response.json({ revision: memory.prompts.revision })
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

describe('项目发布配置继承与运行时状态', () => {
  it('旧项目无模板默认禁用并继承项目开发分支', async () => {
    memory.project.repository!.branch = 'integration'
    const result = await getProfileReleaseWorkflow('demo')
    expect(result).toMatchObject({
      override: null,
      template: null,
      templateId: null,
      effective: { enabled: false, developmentBranch: 'integration' },
      preview: '',
      prompt: { status: 'synced', revision: 7 },
    })
    expect(memory.puts).toEqual([])
    expect(memory.writes).toEqual([])
  })

  it('继承模板、项目覆盖与显式禁用优先级正确，不因模板启用而忽略禁用覆盖', () => {
    memory.template = template()
    const project = { ...memory.project, templateId: 'gitflow' }
    expect(resolveReleaseWorkflow(project)).toMatchObject({
      override: null,
      templateId: 'gitflow',
      effective: enabled(),
    })
    const override = normalizeReleaseWorkflow({ enabled: true, releaseBranch: 'main' })
    expect(resolveReleaseWorkflow({ ...project, releaseWorkflow: override }).effective).toEqual(override)
    const stopped = resolveReleaseWorkflow({ ...project, releaseWorkflow: disabled() })
    expect(stopped.effective.enabled).toBe(false)
    expect(stopped.preview).toBe('')
  })

  it('GET 区分运行时发布段匹配、过期与损坏，不仅比较版本数字', async () => {
    memory.project.releaseWorkflow = enabled()
    expect((await getProfileReleaseWorkflow('demo')).prompt).toMatchObject({
      status: 'outdated',
      revision: 7,
    })
    memory.prompts.config.delivery = applyManagedReleaseSection(
      '额外手工正文',
      renderReleaseWorkflow(enabled()),
    )
    expect((await getProfileReleaseWorkflow('demo')).prompt).toEqual({ status: 'synced', revision: 7 })
    memory.prompts.config.delivery = '<!-- dsh-sam:release-workflow:start -->损坏'
    expect((await getProfileReleaseWorkflow('demo')).prompt).toMatchObject({
      status: 'outdated',
      error: expect.stringContaining('标记'),
    })
  })

  it('已绑定模板缺失时保留独立覆盖且允许禁用；拒绝静默继承不存在模板', async () => {
    memory.project.templateId = 'deleted'
    memory.project.releaseWorkflow = enabled()
    const view = await getProfileReleaseWorkflow('demo')
    expect(view.effective.enabled).toBe(true)
    expect(view.templateError).toContain('不存在')
    await expect(
      saveProfileReleaseWorkflow('demo', { baseRevision: view.revision, override: null }),
    ).rejects.toThrow('重新应用有效模板')
    expect(memory.puts).toHaveLength(0)
    const stopped = await saveProfileReleaseWorkflow('demo', {
      baseRevision: view.revision,
      override: disabled(),
    })
    expect(stopped.effective.enabled).toBe(false)
    expect(stopped.prompt.status).toBe('synced')
  })

  it.each(['offline', 'unavailable'] as const)('GET 在 %s 时保留配置并返回 unavailable', async (mode) => {
    memory.project.releaseWorkflow = enabled()
    if (mode === 'offline') memory.online = false
    else memory.clientAvailable = false
    const result = await getProfileReleaseWorkflow('demo')
    expect(result.effective.enabled).toBe(true)
    expect(result.prompt).toMatchObject({ status: 'unavailable', revision: null, error: expect.any(String) })
    expect(memory.puts).toEqual([])
  })
})

describe('发布保存的版本控制与应用确认', () => {
  it('PUT 成功后才保存覆盖项，保持其它项目元数据并报告实际运行时版本', async () => {
    const result = await saveProfileReleaseWorkflow('demo', {
      baseRevision: await snapshotRevision(),
      override: enabled(),
    })
    expect(memory.puts).toHaveLength(1)
    expect(memory.puts[0].baseRevision).toBe(7)
    expect(memory.puts[0].config.work).toBe('原工作提示词')
    expect(memory.writes).toHaveLength(1)
    expect(memory.writes[0].file).toBe('/TEST/projects/demo/project.json')
    expect(memory.project.alias).toBe('保留别名')
    expect(memory.project.releaseWorkflow).toEqual(enabled())
    expect(result.prompt).toEqual({ status: 'synced', revision: 8 })
  })

  it('null 恢复模板继承，显式 disabled 移除发布段且不删手工内容', async () => {
    memory.template = template()
    memory.project.templateId = 'gitflow'
    memory.project.releaseWorkflow = disabled()
    const inherited = await saveProfileReleaseWorkflow('demo', {
      baseRevision: await snapshotRevision(),
      override: null,
    })
    expect(inherited.override).toBeNull()
    expect(inherited.effective.enabled).toBe(true)
    expect(memory.project.releaseWorkflow).toBeNull()
    expect(extractManagedReleaseSection(memory.prompts.config.delivery)).toBe(
      renderReleaseWorkflow(enabled()),
    )
    const stopped = await saveProfileReleaseWorkflow('demo', {
      baseRevision: inherited.revision,
      override: disabled(),
    })
    expect(stopped.effective.enabled).toBe(false)
    expect(extractManagedReleaseSection(memory.prompts.config.delivery)).toBeNull()
    expect(memory.prompts.config.delivery).toContain('手工交付正文')
    expect(memory.prompts.config.work).toBe('原工作提示词')
  })

  it('过期配置版本抛出专用 409 冲突类，运行时与元数据均无写入', async () => {
    const before = structuredClone(memory.project)
    await expect(
      saveProfileReleaseWorkflow('demo', { baseRevision: 'stale', override: enabled() }),
    ).rejects.toBeInstanceOf(ReleaseWorkflowConflict)
    expect(memory.project).toEqual(before)
    expect(memory.writes).toEqual([])
    expect(memory.puts).toEqual([])
  })

  it('模板被更新会使旧 GET 版本失效，不用旧配置覆盖新模板', async () => {
    memory.template = template()
    memory.project.templateId = 'gitflow'
    const revision = await snapshotRevision()
    memory.template.releaseWorkflow = normalizeReleaseWorkflow({ enabled: true, releaseBranch: 'main' })
    await expect(
      saveProfileReleaseWorkflow('demo', { baseRevision: revision, override: null }),
    ).rejects.toBeInstanceOf(ReleaseWorkflowConflict)
    expect(memory.puts).toEqual([])
    expect(memory.writes).toEqual([])
  })

  it('运行时 409 后重读最新 revision，保留并发其它提示词、开发段及手工正文', async () => {
    memory.onPut = (_body, index) => {
      if (index !== 0) return
      memory.prompts.revision++
      memory.prompts.config.work = '并发工作提示词'
      memory.prompts.config.delivery +=
        '\n并发手工正文\n<!-- dsh-sam:template-delivery:start -->开发约束<!-- dsh-sam:template-delivery:end -->'
      return Response.json({ error: '并发保存' }, { status: 409 })
    }
    const result = await saveProfileReleaseWorkflow('demo', {
      baseRevision: await snapshotRevision(),
      override: enabled(),
    })
    expect(memory.puts.map((body) => body.baseRevision)).toEqual([7, 8])
    expect(memory.prompts.config.work).toBe('并发工作提示词')
    expect(memory.prompts.config.delivery).toContain('并发手工正文')
    expect(memory.prompts.config.delivery).toContain(
      '<!-- dsh-sam:template-delivery:start -->开发约束<!-- dsh-sam:template-delivery:end -->',
    )
    expect(result.prompt).toEqual({ status: 'synced', revision: 9 })
  })

  it('持续 409 达到有界重试次数后拒绝，不写项目元数据', async () => {
    memory.onPut = () => Response.json({ error: '冲突未解除' }, { status: 409 })
    await expect(
      saveProfileReleaseWorkflow('demo', { baseRevision: await snapshotRevision(), override: enabled() }),
    ).rejects.toThrow('冲突未解除')
    expect(memory.puts).toHaveLength(3)
    expect(memory.writes).toEqual([])
  })

  it('运行时离线 PUT 不修改元数据或提示词', async () => {
    const revision = await snapshotRevision()
    const before = structuredClone(memory.project)
    memory.online = false
    await expect(
      saveProfileReleaseWorkflow('demo', { baseRevision: revision, override: enabled() }),
    ).rejects.toThrow('先启动项目服务')
    expect(memory.project).toEqual(before)
    expect(memory.writes).toEqual([])
    expect(memory.puts).toEqual([])
  })

  it('等待提示词保存时项目其它字段并发修改，保留最新元数据', async () => {
    memory.afterPut = () => {
      memory.project.alias = '并发修改的新别名'
    }
    await saveProfileReleaseWorkflow('demo', { baseRevision: await snapshotRevision(), override: enabled() })
    expect(memory.project.alias).toBe('并发修改的新别名')
    expect(memory.project.releaseWorkflow).toEqual(enabled())
  })

  it('项目锁在等待运行时期间拒绝第二个保存，完成后释放', async () => {
    const revision = await snapshotRevision()
    let finish!: () => void
    let started!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const blocked = new Promise<void>((resolve) => {
      finish = resolve
    })
    memory.onPut = async (_body, index) => {
      if (index === 0) {
        started()
        await blocked
      }
      return undefined
    }
    const first = saveProfileReleaseWorkflow('demo', { baseRevision: revision, override: enabled() })
    await entered
    await expect(
      saveProfileReleaseWorkflow('demo', { baseRevision: revision, override: disabled() }),
    ).rejects.toBeInstanceOf(ReleaseWorkflowConflict)
    finish()
    const saved = await first
    await expect(
      saveProfileReleaseWorkflow('demo', { baseRevision: saved.revision, override: disabled() }),
    ).resolves.toMatchObject({ effective: { enabled: false } })
  })
})

describe('运行时补偿与远端回读', () => {
  it.each(['server-error', 'disconnect'] as const)(
    '远端已提交但返回 %s 时对账并补偿本次发布段',
    async (failure) => {
      const before = structuredClone(memory.project)
      memory.onPut = (body, index) => {
        if (index !== 0) return
        memory.prompts = { revision: memory.prompts.revision + 1, config: structuredClone(body.config) }
        memory.prompts.config.work = '远端同期其它提示词'
        memory.prompts.config.delivery += '\n远端同期手工正文'
        if (failure === 'disconnect') throw new Error('连接在提交后中断')
        return Response.json({ error: '响应失败但已提交' }, { status: 503 })
      }
      await expect(
        saveProfileReleaseWorkflow('demo', { baseRevision: await snapshotRevision(), override: enabled() }),
      ).rejects.toThrow(failure === 'disconnect' ? '连接在提交后中断' : '响应失败但已提交')
      expect(memory.puts).toHaveLength(2)
      expect(extractManagedReleaseSection(memory.prompts.config.delivery)).toBeNull()
      expect(memory.prompts.config.delivery).toContain('远端同期手工正文')
      expect(memory.prompts.config.work).toBe('远端同期其它提示词')
      expect(memory.project).toEqual(before)
      expect(memory.writes).toEqual([])
    },
  )

  it('metadata 写失败只恢复自己的发布段，保留同时更改的其它提示词和手工正文', async () => {
    const old = normalizeReleaseWorkflow({ enabled: true, releaseBranch: 'main' })
    memory.project.releaseWorkflow = old
    const before = structuredClone(memory.project)
    memory.prompts.config.delivery = applyManagedReleaseSection('旧手工正文', renderReleaseWorkflow(old))
    memory.onMetadataWrite = () => {
      memory.prompts.revision++
      memory.prompts.config.work = '写入期间其它修改'
      memory.prompts.config.delivery += '\n写入期间新增手工正文'
      throw new Error('metadata disk full')
    }
    await expect(
      saveProfileReleaseWorkflow('demo', { baseRevision: await snapshotRevision(), override: enabled() }),
    ).rejects.toThrow('metadata disk full')
    expect(memory.puts).toHaveLength(2)
    expect(extractManagedReleaseSection(memory.prompts.config.delivery)).toBe(renderReleaseWorkflow(old))
    expect(memory.prompts.config.delivery).toContain('旧手工正文')
    expect(memory.prompts.config.delivery).toContain('写入期间新增手工正文')
    expect(memory.prompts.config.work).toBe('写入期间其它修改')
    expect(memory.project).toEqual(before)
    expect(memory.writes).toEqual([])
  })

  it('保存后发布段回读不一致则拒绝，不覆盖别人改写的发布段或写入元数据', async () => {
    const before = structuredClone(memory.project)
    memory.afterPut = () => {
      memory.prompts.revision++
      memory.prompts.config.delivery = applyManagedReleaseSection(
        memory.prompts.config.delivery,
        '第三方新发布规则',
      )
    }
    await expect(
      saveProfileReleaseWorkflow('demo', { baseRevision: await snapshotRevision(), override: enabled() }),
    ).rejects.toThrow('回读与发布规则不一致')
    expect(extractManagedReleaseSection(memory.prompts.config.delivery)).toBe('第三方新发布规则')
    expect(memory.puts).toHaveLength(1)
    expect(memory.writes).toEqual([])
    expect(memory.project).toEqual(before)
  })

  it('提示词写成功但项目发布配置并发变化时拒绝元数据写入并补偿发布段', async () => {
    memory.afterPut = () => {
      memory.project.releaseWorkflow = disabled()
    }
    await expect(
      saveProfileReleaseWorkflow('demo', { baseRevision: await snapshotRevision(), override: enabled() }),
    ).rejects.toBeInstanceOf(ReleaseWorkflowConflict)
    expect(memory.project.releaseWorkflow).toEqual(disabled())
    expect(memory.writes).toEqual([])
    expect(extractManagedReleaseSection(memory.prompts.config.delivery)).toBeNull()
  })
})
