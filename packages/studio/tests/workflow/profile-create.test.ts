import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectMeta } from '../../src/server/infra/dsh-client.js'
import type { AgentDefaultsForm, AgentDefaultsSnapshot } from '../../src/shared/agent-defaults.js'
import type { WorkflowTemplate } from '../../src/shared/types.js'

const memory = vi.hoisted(() => ({
  project: {} as ProjectMeta,
  adjacentSource: null as ProjectMeta | null,
  template: null as WorkflowTemplate | null,
  agentDefaults: [] as Array<AgentDefaultsForm & { name: string }>,
  files: new Map<string, string>(), downloaded: [] as any[], running: false,
  settings: {} as any, stream: vi.fn(), remove: vi.fn(), health: vi.fn(),
  panelToken: vi.fn(), invalidatePanelToken: vi.fn(),
  applyTemplate: vi.fn(), syncSkills: vi.fn(), syncMcps: vi.fn(), syncPrepare: vi.fn(), run: vi.fn(),
}))
vi.mock('../../src/server/infra/dsh-client.js', () => ({
  health: memory.health, keyFromEnv: () => '', panelToken: memory.panelToken, invalidatePanelToken: memory.invalidatePanelToken,
  listDir: () => memory.adjacentSource ? [{ name: 'other', isDirectory: () => true }] : [],
  removePersistedPanelToken: vi.fn(),
  readOverlay: () => ({ host: '127.0.0.1', port: 3456 }),
  readProject: (name: string) => structuredClone(name === 'other' ? memory.adjacentSource : memory.project),
  readProfilePackage: () => ({ dependencies: {}, bundles: [] }),
  management: async () => ({
    base: 'http://isolated', token: 'fake', cookie: 'session=fixture',
    get: async (path: string) => path === 'state' ? { health: { runtime: { state: 'ready' } } } : structuredClone(memory.settings),
  }),
}))
vi.mock('../../src/server/infra/exec.js', () => ({
  PATHS: { root: '/isolated', bin: '/isolated/bin', dshHome: '/isolated/dsh-home', state: '/isolated/state' },
  PROJECTS: '/isolated/data/projects', PROFILES: '/isolated/dsh-home/profiles',
  LOGS: '/isolated/logs', MODELS: '/isolated/config/models.patch.yml', PORT: 3090, RUNTIME: '/isolated',
  isPortListening: () => memory.running, getPanelProxyEnabled: () => false, proxyEnv: () => ({}),
  run: (...args: unknown[]) => memory.run(...args),
  runStreaming: (...args: unknown[]) => memory.stream(...args),
}))
vi.mock('../../src/server/infra/runtime.js', () => ({
  IS_WIN_HOST: false, USES_WSL: false, WSL_INFO: {},
  rtExists: (path: string) => memory.files.has(path), rtMkdir: vi.fn(),
  rtReadText: (path: string) => memory.files.get(path) ?? '', rtStat: () => ({ mtimeMs: 0 }),
  rtListDir: (path: string) => [...memory.files.keys()]
    .filter((file) => file.startsWith(`${path}/`) && !file.slice(path.length + 1).includes('/'))
    .map((file) => ({ name: file.slice(path.length + 1), isFile: () => true, isDirectory: () => false })),
  rtWriteTextAtomic: (path: string, text: string) => memory.files.set(path, text),
  rtRemoveFileSync: (path: string) => memory.files.delete(path), rtRemoveTree: memory.remove, toHostPath: (path: string) => path,
  rtWriteText: (path: string, text: string) => {
    memory.files.set(path, text)
    if (path.endsWith('/project.json')) memory.project = JSON.parse(text)
  },
}))
vi.mock('../../src/server/services/catalog.js', () => ({
  listDownloaded: () => memory.downloaded, specName: (value: string) => value,
  clearProfileModel: vi.fn(), downloadPlugins: vi.fn(), writeProfileModel: vi.fn(), writeProfileProviders: vi.fn(),
}))
vi.mock('../../src/server/services/identity.js', () => ({
  readDingtalkIdentity: (id = 'default') => id === 'missing' ? null : { clientId: `app-${id}`, clientSecret: `fixture-${id}` },
  resolveRepositoryIdentity: () => undefined,
  resolveGithubCli: () => '/isolated/gh', getRepositoryIdentityToken: () => '', resolveFeishuCli: () => '/isolated/lark',
}))
vi.mock('../../src/server/services/local-agents/index.js', () => ({
  resolveProfileAgentRuntimeEnv: async () => ({}),
  getAgentRuntimeRegistry: () => ({
    listExecutionDefaults: () => memory.agentDefaults,
    profileConfigHomes: (input: { fixtureHome?: string }) => input.fixtureHome ? { fixtureHome: input.fixtureHome } : {},
  }),
  requireProfileExecutor: (id: string) => {
    const directory = new Map([['dsh', '.agents/skills'], ['codex', '.agents/skills'], ['claude-code', '.claude/skills'], ['fixture-agent', '.fixture/skills']]).get(id)
    if (!directory) throw new Error('不支持的初始执行器')
    return { id, skillDirectory: directory, mcp: id === 'dsh' ? 'dsh-overlay' : 'workspace-json' }
  },
}))
vi.mock('../../src/server/services/profile-env/runtime.js', () => ({ ensureProfileServiceLoadsSkillsEnv: vi.fn() }))
vi.mock('../../src/server/services/skills/catalog.js', () => ({ listSkills: () => [{ id: 'skill-one' }] }))
vi.mock('../../src/server/services/skills/bindings.js', () => ({
  syncProfileSkillsAndEnv: (...args: unknown[]) => memory.syncSkills(...args),
}))
vi.mock('../../src/server/services/mcps/definitions.js', () => ({ listMcps: () => [{ id: 'mcp-one' }] }))
vi.mock('../../src/server/services/mcps/bindings.js', () => ({
  syncProfileMcpsAndEnv: (...args: unknown[]) => memory.syncMcps(...args),
}))
vi.mock('../../src/server/services/templates.js', () => ({
  getTemplate: () => memory.template,
  assertSafeClonePath: (value: string) => value,
}))
vi.mock('../../src/server/services/workflow-apply.js', () => ({
  syncExecutorPrepareRuntime: (...args: unknown[]) => memory.syncPrepare(...args),
}))
vi.mock('../../src/server/services/profile/environment.js', () => ({
  applyWorkflowTemplateToProfile: (...args: unknown[]) => memory.applyTemplate(...args),
  getProfileSharedEnvState: vi.fn(), saveProfileSharedEnv: vi.fn(), saveProfileSkillsConfig: vi.fn(), saveProfileMcpsConfig: vi.fn(),
}))
// 此文件验证创建装配；生命周期队列、持久化与恢复在 profile-lifecycle 中独立覆盖。
vi.mock('../../src/server/services/profile/lifecycle/runtime.js', () => ({
  isProfileCreationPending: () => false,
  withProfileCreation: (_name: string, action: () => Promise<unknown>) => action(),
  profileLifecycleController: (invoke: (name: string, action: string) => Promise<unknown>) => ({
    execute: invoke,
    remove: (_name: string, action: () => Promise<unknown>) => action(),
  }),
  rememberCreatedProfile: vi.fn(),
  recoverRuntimeProfiles: vi.fn(),
}))

import * as profile from '../../src/server/services/profile.js'
import { loadPersistedCreateJobs, sanitizeCreateJobText } from '../../src/server/services/profile/create-job-store.js'
import { previewProfileAgentDefaults, syncProfileAgentDefaults } from '../../src/server/services/profile/agent-defaults.js'
import { saveProfileSource } from '../../src/server/services/profile/source-save.js'
import { PROFILE_SOURCE_BY_ID } from '../../src/web/sources/strategies.js'

const { createProfile, profileSource, serviceAction } = profile
const demo = {
  name: 'demo', port: 3456, repo: 'team/app', allow: 'tester',
  repository: { provider: 'github' as const, baseUrl: 'https://github.com' },
}
const project = '/isolated/data/projects/demo'
const marker = `${project}/.manager-creation`
const overlay = `${project}/machine.patch.yml`
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

beforeEach(() => {
  vi.clearAllMocks()
  memory.project = {}
  memory.adjacentSource = null
  memory.template = null
  memory.agentDefaults = []
  memory.files.clear()
  memory.downloaded = []
  memory.running = false
  memory.settings = {}
  memory.health.mockReset().mockResolvedValue({ state: 'ready' })
  memory.stream.mockImplementation(async (_command, _args, _timeout, env) => {
    memory.running = true
    memory.files.set(marker, env.MANAGER_CREATION_ID)
    memory.files.set(overlay, '- id: dsh-superagent\n  config:\n    stateDir: /isolated/state\n')
    return { ok: true, stdout: 'fake created', stderr: '' }
  })
  memory.applyTemplate.mockResolvedValue({ ok: true })
  memory.syncSkills.mockResolvedValue({ envChanged: false })
  memory.syncMcps.mockResolvedValue({ envChanged: false, overlayChanged: false, mcpJsonChanged: false })
  memory.syncPrepare.mockResolvedValue(true)
  memory.run.mockReset().mockImplementation(async (command, args) => command === 'python3' && args.at(-1) === 'status'
    ? { ok: false, code: 1, stdout: JSON.stringify({ pids: [], manually_stopped: true }), stderr: '' }
    : { ok: true, code: 0, stdout: '', stderr: '' })
})

describe('Profile 停止与实际进程状态', () => {
  const busy = { ok: false, code: 1, stdout: '', stderr: 'Another dsh-superagent control operation is in progress.\n' }
  const timeout = { ok: false, code: 1, stdout: '', stderr: 'Graceful stop timed out; no forced kill was sent. Check status.' }
  const success = { ok: true, code: 0, stdout: 'dsh-superagent stopped.', stderr: '' }
  const status = (pids: number[], manual: boolean) => ({
    ok: false, code: 1, stdout: JSON.stringify({ pids, manually_stopped: manual }), stderr: '',
  })
  const actions = () => memory.run.mock.calls.map(([, args]) => args.at(-1))

  it.each([
    [timeout, status([1456], true), '1456'],
    [success, status([1456, 2456], false), '1456, 2456'],
    [timeout, status([], false), '手动停止标记'],
    [success, { ...busy, stderr: 'cannot inspect' }, '读取 demo 服务状态失败'],
  ] as const)('即使 HTTP 已断开，缺少停服证据仍保留失败 %#', async (stop, check, reason) => {
    memory.health.mockResolvedValue({ state: 'down' })
    memory.run.mockResolvedValueOnce(stop).mockResolvedValueOnce(check)
    await expect(serviceAction('demo', 'stop')).resolves.toMatchObject({
      ok: false, verified: false, error: expect.stringContaining(reason),
    })
    expect(actions()).toEqual(['stop', 'status'])
    expect(memory.health).not.toHaveBeenCalled()
  })

  it('停止超时后复查已无进程且有手停标记，不重复发送停止信号', async () => {
    memory.run.mockResolvedValueOnce(timeout).mockResolvedValueOnce(status([], true))
    await expect(serviceAction('demo', 'stop')).resolves.toMatchObject({ ok: true, verified: true, state: 'stopped' })
    expect(actions()).toEqual(['stop', 'status'])
  })

  it('遇到其他 CLI 持有排他锁时，停止和核查分别重试被拒的命令', async () => {
    vi.useFakeTimers()
    memory.run.mockResolvedValueOnce(busy).mockResolvedValueOnce(success).mockResolvedValueOnce(busy)
    const stopping = serviceAction('demo', 'stop')
    await vi.advanceTimersByTimeAsync(500)
    await expect(stopping).resolves.toMatchObject({ ok: true, verified: true })
    expect(actions()).toEqual(['stop', 'stop', 'status', 'status'])
  })

  it('持续持锁会有限重试并明确报错', async () => {
    vi.useFakeTimers()
    memory.run.mockResolvedValue(busy)
    const stopping = serviceAction('demo', 'stop')
    await vi.advanceTimersByTimeAsync(6_000)
    await expect(stopping).resolves.toMatchObject({ ok: false, verified: false, error: expect.stringContaining('未确认') })
    expect(actions().filter(action => action === 'stop')).toHaveLength(5)
    expect(memory.health).not.toHaveBeenCalled()
  })
})

describe('Profile 创建装配与下次启动同步', () => {
  it('创建实例时导入快照，已有实例只在确认有效的同步预览后更新', async () => {
    const form: AgentDefaultsForm & { name: string } = { name: 'Codex',
      schema: { agentId: 'codex', schemaVersion: 1, fields: [{ key: 'model', label: '默认模型', kind: 'model' }] },
      snapshot: { agentId: 'codex', schemaVersion: 1, revision: '1'.repeat(64), values: { model: 'first-model' } },
    }
    memory.agentDefaults = [form]
    const view = { revision: 3, supported: { codex: 1 }, overrides: { codex: [] as string[] }, defaults: [] as AgentDefaultsSnapshot[] }
    const writes: Array<{ revision: number; defaults: AgentDefaultsSnapshot[] }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, request: RequestInit) => {
      expect(url).toBe('http://isolated/orchestrator/api/execution/agent-defaults')
      if (request.method === 'GET') return Response.json(view)
      expect(request.method).toBe('PUT')
      const input = JSON.parse(String(request.body)) as (typeof writes)[number]
      if (input.revision !== view.revision) return new Response(null, { status: 409 })
      writes.push(input)
      view.defaults = input.defaults
      view.revision++
      return Response.json({ revision: view.revision })
    }))

    const created = await createProfile(demo)
    expect(created.warning).toBeUndefined()
    expect(writes).toEqual([{ revision: 3, defaults: [form.snapshot] }])
    const next = { ...form.snapshot, revision: '2'.repeat(64), values: { model: 'second-model' } }
    memory.agentDefaults = [{ ...form, snapshot: next }]
    const preview = await previewProfileAgentDefaults('demo')
    expect(preview.changes).toMatchObject([{ field: 'model', before: 'first-model', after: 'second-model', overridden: false }])
    expect(writes).toHaveLength(1)

    view.overrides.codex = ['model']
    view.revision++
    await expect(syncProfileAgentDefaults('demo', preview.confirmation)).rejects.toThrow('重新预览')
    expect(writes).toHaveLength(1)
    const confirmed = await previewProfileAgentDefaults('demo')
    expect(confirmed.changes).toMatchObject([{ field: 'model', overridden: true }])
    await expect(syncProfileAgentDefaults('demo', confirmed.confirmation)).resolves.toMatchObject({ updated: true })
    expect(writes.at(-1)).toEqual({ revision: 5, defaults: [next] })
  })

  it('创建时旧版插件缺少快照接口，仍保留已创建的实例并提示手动同步', async () => {
    memory.agentDefaults = [{ name: 'Codex', schema: { agentId: 'codex', schemaVersion: 1, fields: [] },
      snapshot: { agentId: 'codex', schemaVersion: 1, revision: '1'.repeat(64), values: { model: 'first-model' } } }]
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })))

    await expect(createProfile(demo)).resolves.toMatchObject({ name: 'demo', warning: expect.stringContaining('手动同步') })
    expect(memory.files.has(`${project}/project.json`)).toBe(true)
    expect(memory.remove).not.toHaveBeenCalled()
  })

  it('仅显式 reviewGate 时也应用执行器规则，不依赖模板或技能非空', async () => {
    await createProfile({ ...demo, reviewGate: true })
    expect(memory.files.has(marker)).toBe(false)
    expect(memory.applyTemplate).toHaveBeenCalledWith('demo', expect.objectContaining({
      templateId: null, reviewGate: true, baseBranch: '',
    }), expect.any(Object))
    expect(memory.stream.mock.calls[0][1].at(-1)).toBe('dsh')
    expect(memory.applyTemplate.mock.calls[0][1]).not.toHaveProperty('executorType')
    expect(memory.files.get('/isolated/bin/dsh')).toContain('skills.env')
    const rendered = memory.files.get('/isolated/bin/new-project')!
    expect(rendered).toContain('BASE="/isolated"')
    expect(rendered).not.toContain('@ROOT@')
    expect(rendered).toContain('"$BASE/data/projects/$PROFILE/machine.patch.yml"')
    expect(rendered).toContain('"$BASE/toolchain/dsh/bin/dsh"')
    expect(rendered).not.toContain('"$BASE/projects/')
    expect(rendered).not.toContain('"$BASE/cli/')
  })

  it('模板默认技能与 MCP 一起初始化，显式基准分支覆盖模板默认值', async () => {
    memory.template = {
      id: 'custom', name: '自定义', description: '',
      workflow: { baseBranch: 'dev', branchPrefix: 'feature', linkNodeModules: false },
      executorDefaults: { reviewGate: true }, promptOverrides: {}, skills: ['skill-one'], mcps: ['mcp-one'],
    }
    await createProfile({ ...demo, templateId: 'custom', branch: 'maintenance', executorType: 'codex' })
    expect(memory.stream.mock.calls[0][1].at(-1)).toBe('codex')
    expect(memory.applyTemplate.mock.calls[0][1]).not.toHaveProperty('executorType')
    expect(memory.project).toMatchObject({ templateId: 'custom', executorType: 'codex', skills: ['skill-one'], mcps: ['mcp-one'],
      repository: { ...demo.repository, repo: demo.repo, branch: 'maintenance' } })
    expect(memory.project).not.toHaveProperty('repo')
    expect(memory.project).not.toHaveProperty('branch')
    expect(await profile.detail('demo')).toMatchObject({ repo: demo.repo, branch: 'maintenance', repository: memory.project.repository })
    expect(memory.applyTemplate).toHaveBeenCalledWith('demo', expect.objectContaining({ baseBranch: 'maintenance', reviewGate: true }), expect.any(Object))
    expect(memory.syncSkills).toHaveBeenCalledWith('demo', expect.objectContaining({ skills: ['skill-one'], strictDependencies: true, baseBranch: 'maintenance' }))
    expect(memory.syncMcps).toHaveBeenCalledWith('demo', expect.objectContaining({ mcps: ['mcp-one'], strictDependencies: true, executorType: 'codex' }))
  })

  it('只指定初始本机智能体时直接初始化，无需套用空模板', async () => {
    await createProfile({ ...demo, executorType: 'claude-code' })
    expect(memory.stream.mock.calls[0][1].at(-1)).toBe('claude-code')
    expect(memory.applyTemplate).not.toHaveBeenCalled()
    expect(memory.project.executorType).toBe('claude-code')
  })

  it('不支持的初始目标在创建前拒绝，避免无提示切换为内置 DSH', async () => {
    await expect(createProfile({ ...demo, executorType: 'unknown' })).rejects.toThrow('初始执行器')
    expect(memory.stream).not.toHaveBeenCalled()
  })

  it('根据注册策略保存新增智能体的 Profile 配置目录并选择挂载方式', async () => {
    await createProfile({ ...demo, executorType: 'fixture-agent', fixtureHome: '/opt/fixture-config' })
    const [, args, , env] = memory.stream.mock.calls[0]
    expect(args.at(-1)).toBe('fixture-agent')
    expect(env).toMatchObject({ PROFILE_SKILL_DIRECTORY: '.fixture/skills', PROFILE_MCP_LAYOUT: 'workspace-json' })
    expect(memory.project.executorType).toBe('fixture-agent')
    expect(memory.project).toHaveProperty('fixtureHome', '/opt/fixture-config')
  })

  it('缺失技能在运行创建脚本前即拒绝', async () => {
    await expect(createProfile({ name: 'demo', port: 3456, repo: 'team/app', skills: ['missing'] })).rejects.toThrow('统一技能库中不存在')
    expect(memory.running).toBe(false)
    expect(memory.files.size).toBe(0)
  })

  it('残留项目数据没有 overlay 和 DSH Profile 时也禁止覆盖或回滚', async () => {
    memory.files.set(project, 'existing directory')
    memory.files.set(`${project}/state/tickets.db`, 'existing tickets')
    await expect(createProfile(demo)).rejects.toThrow('已保留原数据')
    expect(memory.stream).not.toHaveBeenCalled()
    expect(memory.remove).not.toHaveBeenCalled()
  })

  it('检查后被另一个任务占用时不删除其数据', async () => {
    memory.stream.mockImplementationOnce(async () => {
      memory.files.set(marker, 'another-attempt')
      return { ok: false, stderr: 'already exists' }
    })
    await expect(createProfile(demo)).rejects.toThrow('already exists')
    expect(memory.remove).not.toHaveBeenCalled()
    expect(memory.run).not.toHaveBeenCalled()
  })

  it('脚本成功返回时若目录已被换走，停止写入并保留数据', async () => {
    memory.stream.mockImplementationOnce(async () => {
      memory.files.set(marker, 'another-attempt')
      memory.files.set(`${project}/project.json`, 'old project')
      return { ok: true, stdout: '' }
    })
    await expect(createProfile(demo)).rejects.toThrow('无法确认新项目目录的归属')
    expect(memory.files.get(`${project}/project.json`)).toBe('old project')
    expect(memory.remove).not.toHaveBeenCalled()
  })

  it('创建脚本已独占目录后失败只清理本次创建的资源', async () => {
    memory.stream.mockImplementationOnce(async (_command, _args, _timeout, env) => {
      memory.files.set(marker, env.MANAGER_CREATION_ID)
      return { ok: false, stderr: 'clone failed' }
    })
    await expect(createProfile({ ...demo, clone: '/outside/repo' })).rejects.toThrow('clone failed')
    expect(memory.remove.mock.calls.map(([path]) => path)).toEqual([
      '/isolated/dsh-home/profiles/demo', '/isolated/bin/superagent-cli-demo', '/isolated/bin/superagent-service-demo', project,
    ])
  })

  it('创建失败后保留带失败命令的任务记录，并可在 Studio 重启后恢复', async () => {
    memory.stream.mockImplementationOnce(async (_command, _args, _timeout, env, onChunk) => {
      memory.files.set(marker, env.MANAGER_CREATION_ID)
      const output = '[CREATE_FAILURE] exit=128 line=167 stage=6. base clone command=git clone "$CLONE_URL" "$CLONE"\nfatal: repository unavailable\n'
      onChunk?.(output)
      return { ok: false, code: 128, stdout: output, stderr: '' }
    })
    const { id } = profile.startCreateProfile(demo)
    await vi.waitFor(() => expect(profile.readCreateJob(id).status).toBe('failed'))
    const failed = profile.readCreateJob(id)
    expect(failed).toMatchObject({
      status: 'failed',
      failure: { stage: '6. base clone', line: 167, command: 'git clone "$CLONE_URL" "$CLONE"', exitCode: 128 },
    })
    expect(failed.log).toContain('fatal: repository unavailable')
    expect(memory.files.has(`/isolated/state/profile-create-jobs/${id}.json`)).toBe(true)

    const interruptedId = 'abcd1234'
    memory.files.set(`/isolated/state/profile-create-jobs/${interruptedId}.json`, JSON.stringify({
      id: interruptedId, name: 'interrupted', status: 'running', steps: [], log: 'last output',
      startedAt: new Date().toISOString(), error: null, result: null,
    }))
    const [restored] = loadPersistedCreateJobs().filter((item) => item.id === interruptedId)
    expect(restored).toMatchObject({ status: 'failed', error: expect.stringContaining('Studio 重启'), failure: { stage: 'Studio 重启' } })
    expect(JSON.parse(memory.files.get(`/isolated/state/profile-create-jobs/${interruptedId}.json`)!).status).toBe('failed')
  })

  it('诊断文本脱敏常见凭据格式', () => {
    expect(sanitizeCreateJobText('password=plain-value Bearer opaque-value github_pat_1234567890123456789012345'))
      .toBe('password=[REDACTED] Bearer [REDACTED] [REDACTED_TOKEN]')
  })

  it('停止服务期间若已换成其他实例则终止回滚', async () => {
    memory.stream.mockImplementationOnce(async (_command, _args, _timeout, env) => {
      memory.files.set(marker, env.MANAGER_CREATION_ID)
      return { ok: false, stderr: 'setup failed' }
    })
    memory.run.mockImplementationOnce(async () => {
      memory.files.set(marker, 'other-project')
      return { ok: true, stderr: '', stdout: '' }
    })
    await expect(createProfile(demo)).rejects.toThrow('项目已更换')
    expect(memory.remove).not.toHaveBeenCalled()
  })

  it.each(['', '    profileId: "" # old\r\n', "    profileId: '  '\r\n"])('启动补齐旧 Profile 标识并保留其他条目 %s', async oldField => {
    const header = '- id: dsh-superagent-feishu\r\n  config:\r\n    profileId: custom-bot\r\n'
    const tail = '    stateDir: /state\r\n- id: other\r\n  disabled: true\r\n'
    memory.files.set(overlay, `${header}- id: dsh-superagent\r\n  config:\r\n${oldField}${tail}`)
    await serviceAction('demo', 'start')
    const patched = memory.files.get(overlay)
    expect(patched).toBe(`${header}- id: dsh-superagent\r\n  config:\r\n    profileId: "demo"${oldField.includes('#') ? ' # old' : ''}\r\n${tail}`)
    await serviceAction('demo', 'restart')
    expect(memory.files.get(overlay)).toBe(patched)
  })

  it('重启后先刷新对应端口的缓存再读取面板信息', async () => {
    await expect(serviceAction('demo', 'restart')).resolves.toMatchObject({ ok: true })
    expect(memory.invalidatePanelToken).toHaveBeenCalledWith(3456)
    expect(memory.panelToken).toHaveBeenCalledWith(3456)
    expect(memory.run.mock.invocationCallOrder[0]).toBeLessThan(memory.invalidatePanelToken.mock.invocationCallOrder[0])
    expect(memory.invalidatePanelToken.mock.invocationCallOrder[0]).toBeLessThan(memory.panelToken.mock.invocationCallOrder[0])
  })

  it('启动控制脚本异常退出时也刷新面板缓存后再复核服务状态', async () => {
    memory.run.mockResolvedValueOnce({ ok: false, code: 1, stdout: '', stderr: 'timed out' })
    await expect(serviceAction('demo', 'start')).resolves.toMatchObject({ ok: true, verified: true, state: 'ready' })
    expect(memory.invalidatePanelToken).toHaveBeenCalledWith(3456)
    expect(memory.invalidatePanelToken.mock.invocationCallOrder[0]).toBeLessThan(memory.health.mock.invocationCallOrder[0])
  })

  it('重启保留自定义远程标识', async () => {
    const original = '- id: dsh-superagent\n  config:\n    profileId: "prod-team" # custom\n    stateDir: /state\n'
    memory.files.set(overlay, original)
    await serviceAction('demo', 'restart')
    expect(memory.files.get(overlay)).toBe(original)
  })

  it.each(['dev$(touch /tmp/unwanted)', 'main;echo injected', 'a..b', 'bad\nbranch'])(
    '不合法基准分支 %s 在任何运行时写入或进程启动前拒绝', async branch => {
      await expect(createProfile({ name: 'demo', port: 3456, repo: 'team/app', branch })).rejects.toThrow('基准分支格式不合法')
      expect(memory.running).toBe(false)
      expect(memory.files.size).toBe(0)
      expect(memory.applyTemplate).not.toHaveBeenCalled()
      expect(memory.syncSkills).not.toHaveBeenCalled()
      expect(memory.run).not.toHaveBeenCalled()
    },
  )

  it('停机保存留下的 pendingExecutorSync 在下次启动同步 prepare', async () => {
    memory.project = { repository: { ...demo.repository, repo: demo.repo, branch: 'HEAD' }, pendingExecutorSync: true }
    await expect(serviceAction('demo', 'start')).resolves.toMatchObject({ ok: true })
    expect(memory.syncPrepare).toHaveBeenCalledWith('demo', expect.any(Function))
    const ensure = memory.syncPrepare.mock.calls[0][1]
    ensure()
    expect(memory.files.get('/isolated/bin/dsh')).toContain('skills.env')
    expect(memory.files.get('/isolated/bin/prepare-profile-workspace')).toContain('PROFILE_SKILLS_DIR')
  })
})

describe('仓库身份和分支', () => {
  it('缺少平台时不创建实例，也不从旧字段推断迁移来源', async () => {
    await expect(createProfile({ ...demo, repository: undefined })).rejects.toThrow('代码库平台')
    expect(memory.stream).not.toHaveBeenCalled()
    memory.project = JSON.parse('{"repo":"team/app","branch":"dev"}')
    expect(await profile.detail('demo')).toMatchObject({ repo: null, branch: null, repository: null })
    expect(() => profile.repositoryMigrationPreview('demo', demo)).toThrow('没有可迁移的代码库元数据')
  })

  it('迁移预览分开显示来源和目标的仓库平台、站点和分支', () => {
    memory.project = { repository: { ...demo.repository, repo: demo.repo, branch: 'main' } }
    const target = { provider: 'gitea' as const, baseUrl: 'https://git.example.test/code' }
    const preview = profile.repositoryMigrationPreview('demo', {
      name: 'next', port: 4444, repository: target, repo: 'team/next', branch: 'dev',
    })
    expect(preview.source).toMatchObject({ ...demo.repository, repo: demo.repo })
    expect(preview.target).toMatchObject({ ...target, repo: 'team/next', branch: 'dev' })
  })

  it('保存仓库身份保留工作流最新分支，不从表单覆盖仓库或写入旧字段', async () => {
    const repository = { ...demo.repository, repo: demo.repo, branch: 'main' }
    memory.project = { repository }
    const config = { ...demo.repository, repository: demo.repo }
    memory.settings = { sources: [{ id: 'github', revision: 2, value: { config } }] }
    vi.stubGlobal('fetch', vi.fn(async () => {
      memory.project.repository = { ...repository, branch: 'integration' }
      return { ok: true, json: async () => ({ revision: 3 }) }
    }))
    await profileSource('demo', 3456, {
      id: 'github', revision: 2, value: { config },
      meta: { allow: 'tester', repo: 'wrong/app', branch: 'stale', repository: { identityRef: 'ci', branch: 'stale' } },
    })
    expect(memory.project).toEqual({ allow: 'tester', repository: { ...repository, branch: 'integration', identityRef: 'ci' } })
  })
})

describe('消息来源和名单策略一起保存', () => {
  const writes: Array<{ block: string; revision: number; value: any }> = []
  const request = (syncChat: string, creating = false) => {
    const strategy = PROFILE_SOURCE_BY_ID.feishu
    const state = { ...strategy.defaultState(true), chatId: 'oc_Target', identityRef: 'robot', syncChat }
    const { extraPayload, config } = strategy.buildSaveArgs(state, '/isolated')
    return {
      id: 'feishu', enabledRow: true, ...extraPayload, value: { enabled: true, config },
      ...creating ? {} : { revision: 4, policyRevision: 9 },
    }
  }

  beforeEach(() => {
    writes.length = 0
    memory.settings = {
      sources: [{ id: 'feishu', revision: 4, value: { enabled: false, config: {} } }],
      blocks: { policy: { revision: 9, value: { sources: { feishu: { syncChat: 'oc_Old', allowed: [{ id: 'old' }] } } } } },
    }
    vi.stubGlobal('fetch', vi.fn(async (url: string, opts: RequestInit) => {
      const write = { block: url.split('/').at(-1), ...JSON.parse(String(opts.body)) }
      writes.push(write)
      return { ok: true, json: async () => ({ revision: write.revision + 1 }) }
    }))
  })

  it.each(['', 'oc_New'])('可清空或更新同步群 %s 而不覆盖名单', async syncChat => {
    await profileSource('demo', 3456, request(syncChat))
    expect(writes.map(w => [w.block, w.revision])).toEqual([['policy', 9], ['source:feishu', 4]])
    expect(writes[0].value.sources.feishu).toEqual({ syncChat, allowed: [{ id: 'old' }] })
    expect(memory.project.feishu?.syncChat).toBe(syncChat || null)
  })

  it('创建时按新实例的策略版本写入，机器人身份保存在来源下', async () => {
    memory.files.set('/isolated/bundles/dsh-superagent/package.json', JSON.stringify({
      exports: { './feishu-watch': './lib/feishu-watch.js' },
    }))
    memory.files.set('/isolated/bundles/dsh-superagent/lib/feishu-watch.js', '')
    await createProfile({ ...demo, source: request('oc_New', true) })
    expect(writes[0]).toMatchObject({ block: 'policy', revision: 9, value: { sources: { feishu: { syncChat: 'oc_New' } } } })
    expect(memory.project.feishu?.identityRef).toBe('robot')
    expect(memory.project).not.toHaveProperty('identityRef')
  })

  it('来源入口缺失时在克隆前失败，不留下半成品 Profile', async () => {
    await expect(createProfile({ ...demo, source: request('oc_New', true) })).rejects.toThrow('来源不可用')
    expect(memory.stream).not.toHaveBeenCalled()
    expect(memory.files.size).toBe(0)
  })

  it('不会把 catalog 中实际缺失的来源插件当成可用', async () => {
    memory.downloaded = [{ name: 'dsh-superagent-feishu', spec: 'dsh-superagent-feishu@1.0.0', present: false }]
    await expect(createProfile({ ...demo, source: request('oc_New', true) })).rejects.toThrow('来源不可用')
    expect(memory.stream).not.toHaveBeenCalled()
  })

  it('按本次已保存的群列表写项目元数据，停机后仍可读取', async () => {
    const source = request('oc_New')
    const chats = [...source.value.config.chats, { chatId: 'oc_Second', name: '值班群', listen: 'all' }]
    source.value.config.chats = chats
    await profileSource('demo', 3456, source)
    expect(memory.project.feishu).toEqual({ identityRef: 'robot', chats, directMessages: false, otherChats: 'none', syncChat: 'oc_New' })
    const offline = await profileSource('demo', undefined)
    expect(offline).toMatchObject({ reachable: false, project: { feishu: { chats } } })
    await expect(profileSource('demo', undefined, source)).rejects.toThrow('管理 API 不可用')
  })

  it('保存钉钉清空的群列表时保留服务配置，项目只保存来源元数据', async () => {
    const strategy = PROFILE_SOURCE_BY_ID.dingtalk
    const { config } = strategy.buildSaveArgs({ ...strategy.defaultState(true), identityRef: 'work' })
    memory.settings.sources = [{ id: 'dingtalk', revision: 4, value: { config: { chats: [{ chatId: 'cid-old' }], readPageSize: 20 } } }]
    await profileSource('demo', 3456, { id: 'dingtalk', revision: 4, value: { enabled: true, config } })
    expect(writes[0].value.config).toMatchObject({ chats: [], readPageSize: 20 })
    expect(memory.project.dingtalk).toEqual({ identityRef: 'work', chats: [], directMessages: true, otherChats: 'none' })
  })

  it.each([undefined, '••••••'])('切换钉钉身份时成对更新应用和密钥，忽略表单占位值 %s', async clientSecret => {
    memory.project.dingtalk = { identityRef: 'old' }
    const existing = { clientId: 'app-old', clientSecret: 'fixture-old', directMessages: true }
    memory.settings.sources = [{ id: 'dingtalk', revision: 4, value: { config: existing } }]
    const config = { identityRef: 'work', clientSecret }
    await profileSource('demo', 3456, { id: 'dingtalk', value: { config } })
    expect(writes[0].value.config).toEqual({ clientId: 'app-work', clientSecret: 'fixture-work', directMessages: true })
    expect(memory.project.dingtalk?.identityRef).toBe('work')
  })

  it('单独更改接收范围时校验和保存都沿用已选钉钉身份', async () => {
    memory.project.dingtalk = { identityRef: 'work' }
    memory.adjacentSource = { dingtalk: { identityRef: 'default', directMessages: true } }
    const existing = { clientId: 'app-work', clientSecret: 'fixture-work' }
    memory.settings.sources = [{ id: 'dingtalk', revision: 4, value: { config: existing } }]
    const payload = { id: 'dingtalk', value: { config: { directMessages: true } } }
    profile.validateSourcePayload('demo', payload)
    await profileSource('demo', 3456, payload)
    expect(writes[0].value.config).toEqual({ ...existing, directMessages: true })
    expect(memory.project.dingtalk?.identityRef).toBe('work')
  })

  it('指定钉钉身份已不存在时不写入旧身份或默认身份', async () => {
    memory.project.dingtalk = { identityRef: 'work' }
    const existing = { clientId: 'app-work', clientSecret: 'fixture-work', directMessages: true }
    memory.settings.sources = [{ id: 'dingtalk', revision: 4, value: { config: existing } }]
    const payload = { id: 'dingtalk', value: { config: { identityRef: 'missing' } } }
    await expect(profileSource('demo', 3456, payload)).rejects.toThrow('钉钉应用')
    expect(writes).toEqual([])
    expect(memory.project.dingtalk?.identityRef).toBe('work')
  })

  it('同一机器人其他项目占用的第二个群也会阻止保存', async () => {
    memory.adjacentSource = { feishu: { identityRef: 'robot', chats: [{ chatId: 'oc_Other' }, { chatId: 'oc_Target' }] } }
    await expect(profileSource('demo', 3456, request('oc_New'))).rejects.toThrow('oc_Target 已被 other 使用')
    expect(writes).toEqual([])
    expect(memory.project.feishu).toBeUndefined()
  })

  it.each([undefined, 8])('策略版本 %s 无效时任何配置都不写入', async policyRevision => {
    await expect(profileSource('demo', 3456, { ...request('oc_New'), policyRevision })).rejects.toThrow('策略配置')
    expect(writes).toEqual([])
    expect(memory.project.feishu).toBeUndefined()
  })

  it('来源写失败按自己的策略提交版本补偿，项目元数据不变', async () => {
    const regular = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementationOnce(regular).mockRejectedValueOnce(new Error('source failure'))
    await expect(profileSource('demo', 3456, request('oc_New'))).rejects.toThrow('source failure')
    expect(writes.map(w => [w.block, w.revision, w.value.sources.feishu.syncChat])).toEqual([
      ['policy', 9, 'oc_New'], ['policy', 10, 'oc_Old'],
    ])
    expect(memory.project.feishu).toBeUndefined()
  })

  describe('来源保存与重启', () => {
    const original = '- id: dsh-superagent\n  config:\n    profileId: "demo"\n'
    const active = `${original}- id: dsh-superagent-feishu\n  disabled: false\n`
    const configure = (running = false) => {
      memory.running = running
      memory.files.set(overlay, original)
      const service = vi.spyOn(profile, 'serviceAction').mockImplementation(async (_name, action) => ({ ok: true, action }))
      const ready = vi.spyOn(profile, 'waitReady').mockResolvedValue(true)
      return { service, ready }
    }

    it.each(['失败', '异常', '跳过', '超时'])('首次启用已保存，重启%s时保留完整配置', async mode => {
      const { service, ready } = configure()
      service.mockResolvedValueOnce({ ok: true, action: 'start' })
      if (mode === '异常') service.mockRejectedValueOnce(new Error('internal failure'))
      if (mode === '失败') service.mockResolvedValueOnce({ action: 'restart', ok: false, output: 'internal failure' })
      if (mode === '跳过') service.mockResolvedValueOnce({ action: 'restart', ok: true, skipped: true })
      if (mode === '超时') ready.mockResolvedValueOnce(true).mockResolvedValueOnce(false)

      const result = await saveProfileSource('demo', request('oc_New'))
      expect(result).toMatchObject({ saved: true, pendingRestart: true, restarted: false, revision: 5 })
      expect(result.warning).toContain(mode === '超时' ? '尚未就绪' : '重启')
      expect(result.warning).not.toContain('internal failure')
      expect(service.mock.calls.map(([, action]) => action)).toEqual(['start', 'restart'])
      expect(memory.files.get(overlay)).toBe(active)
      expect(memory.project.feishu).toMatchObject({ identityRef: 'robot', syncChat: 'oc_New' })
      expect(writes.map(write => write.block)).toEqual(['policy', 'source:feishu'])
    })

    it.each([true, false])('首次启用预备阶段超时，恢复原配置与运行状态 running=%s', async running => {
      const { service, ready } = configure(running)
      ready.mockResolvedValueOnce(false)
      await expect(saveProfileSource('demo', request('oc_New'))).rejects.toThrow('尚未就绪')
      expect(service.mock.calls.map(([, action]) => action)).toEqual(running ? ['restart', 'restart'] : ['start', 'stop'])
      expect(memory.files.get(overlay)).toBe(original)
      expect(memory.project.feishu).toBeUndefined()
      expect(writes).toEqual([])
    })

    it('首次启用时遇到明确停机意图，恢复覆盖层且不强行再启动服务', async () => {
      const { service, ready } = configure()
      service.mockResolvedValueOnce({ action: 'start', ok: true, skipped: true })
      await expect(saveProfileSource('demo', request('oc_New'))).rejects.toThrow('已跳过')
      expect(service).toHaveBeenCalledTimes(1)
      expect(ready).not.toHaveBeenCalled()
      expect(memory.files.get(overlay)).toBe(original)
      expect(writes).toEqual([])
    })

    it('首次启用后来源写入失败，同时撤回策略更新和覆盖层变更', async () => {
      const { service } = configure()
      const regular = vi.mocked(fetch).getMockImplementation()!
      vi.mocked(fetch).mockImplementationOnce(regular).mockRejectedValueOnce(new Error('source failure'))
      await expect(saveProfileSource('demo', request('oc_New'))).rejects.toThrow('source failure')
      expect(service.mock.calls.map(([, action]) => action)).toEqual(['start', 'stop'])
      expect(memory.files.get(overlay)).toBe(original)
      expect(memory.project.feishu).toBeUndefined()
      expect(writes.map(write => write.value.sources.feishu.syncChat)).toEqual(['oc_New', 'oc_Old'])
    })

    it('已有来源保存后等待就绪再返回重启成功', async () => {
      const { service, ready } = configure(true)
      memory.files.set(overlay, active)
      await expect(saveProfileSource('demo', request('oc_New'))).resolves.toMatchObject({
        saved: true, pendingRestart: false, restarted: true, revision: 5,
      })
      expect(service.mock.calls.map(([, action]) => action)).toEqual(['restart'])
      expect(ready).toHaveBeenCalledWith('demo', 30_000)
    })

    it('已有来源指定暂缓重启时不会重启服务', async () => {
      const { service, ready } = configure(true)
      memory.files.set(overlay, active)
      await expect(saveProfileSource('demo', { ...request('oc_New'), restart: false })).resolves.toMatchObject({
        saved: true, pendingRestart: true, restarted: false,
      })
      expect(service).not.toHaveBeenCalled()
      expect(ready).not.toHaveBeenCalled()
    })

    it.each([true, false])('关闭来源保存配置后按原运行状态处理重启 running=%s', async running => {
      const { service, ready } = configure(running)
      memory.files.set(overlay, active)
      memory.project = { feishu: { identityRef: 'robot' } }
      ready.mockResolvedValueOnce(false)
      await expect(saveProfileSource('demo', { id: 'feishu', enabledRow: false })).resolves.toMatchObject({
        saved: true, disabled: true, pendingRestart: running, restarted: false,
      })
      expect(service.mock.calls.map(([, action]) => action)).toEqual(running ? ['restart'] : [])
      expect(memory.files.get(overlay)?.trim()).toBe(original.trim())
      expect(memory.project.feishu).toBeNull()
      expect(writes).toEqual([])
    })
  })
})
