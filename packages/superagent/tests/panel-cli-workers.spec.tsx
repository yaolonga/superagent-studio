// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import type { ApiResponse } from '../src/app/api.ts'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { AgentOptionsFields } from '../src/client/settings/agent-options.tsx'
import { all, at, click, field, find, mount, remount, text, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const open = async () => {
  at({ page: 'settings', query: { group: 'execution' } })
  await mount()
}
const checkedAt = '2026-12-13T14:00:00Z'
const choice = (id: string) => document.querySelector<HTMLButtonElement>(`.dt-cli-choice[data-provider="${id}"]`)!
const enableSwitch = (name: string) => find(zh.executionRoutingEnableAgent.replace('{name}', name), '.dt-routing-tiers [role="switch"]') as HTMLButtonElement
const disableSwitch = (name: string) => find(zh.executionRoutingDisableAgent.replace('{name}', name), '.dt-routing-tiers [role="switch"]') as HTMLButtonElement

it('按策略声明渲染通用配置，并保留数字和布尔值的类型', async () => {
  const change = vi.fn()
  await mount(zh, <PanelProvider t={translator(zh)}>
    <AgentOptionsFields editor={{ rows: [[{ kind: 'number', key: 'limit', label: '并发数', min: 0 },
      { kind: 'boolean', key: 'verbose', label: '详细日志' }]] }}
      values={{ limit: 2, verbose: true }} disabled={false} onChange={change} />
  </PanelProvider>)
  await type(field<HTMLInputElement>('并发数'), '0')
  await type(field<HTMLSelectElement>('详细日志'), 'false')
  expect(change.mock.calls).toEqual([[{ limit: 0 }], [{ verbose: false }]])
})

it('浏览本机 CLI 不改变派工，模型和其他设置仍可编辑保存', async () => {
  const codex = { model: 'custom-model', sandbox: 'read-only' as const, reasoningEffort: 'low' }
  server.settings.executor.codex = codex
  await open()
  await click(zh.placementLocal)
  expect(choice('qwen').disabled).toBe(true)
  expect(choice('gemini').querySelector('img')?.src).toMatch(/^data:image\/svg\+xml,/)
  expect(enableSwitch(`Qwen Code · ${zh.executionRoutingLocal}`).disabled).toBe(true)
  await click('Gemini CLI')
  expect(text()).toContain('/usr/local/bin/gemini')
  expect(text()).toContain('gemini 1.2.3')
  expect(text()).toContain(zh.geminiSandbox)
  expect(field<HTMLSelectElement>(zh.geminiModel).value).toBe('')
  for (const label of [zh.codexModel, zh.codexSandbox, zh.claudeModel, zh.claudePermissionMode]) expect(text()).not.toContain(label)
  expect(document.querySelector('.dt-savebar')).toBeNull()
  expect(server.requests.filter(req => req.path === 'settings/executor' && req.method === 'PUT')).toHaveLength(0)
  const originalRouting = structuredClone(server.settings.executor.routing)
  await type(field<HTMLInputElement>(zh.maxWorkers), '4')
  await click(zh.save)
  expect(server.settings.executor).toMatchObject({ maxWorkers: 4, codex, routing: originalRouting })
  expect(server.settings.executor).not.toHaveProperty('driver')
  expect(server.settings.executor).not.toHaveProperty('nodeId')
  expect(server.settings.executor.claude).toBeUndefined()
  server.cliRuntimes = { providers: [{ id: 'gemini', title: 'Gemini CLI', available: false, error: '无法执行', checkedAt }] }
  await click(zh.acpCliRefresh)
  expect(server.requests.filter(req => req.path === 'execution/provider-runtimes?refresh=1')).toHaveLength(1)
  expect(choice('gemini').disabled).toBe(true)
  expect(text()).toContain(zh.acpCliUnavailableHint)
  await type(field<HTMLInputElement>(zh.maxWorkers), '5')
  await click(zh.save)
  expect(server.settings.executor).toMatchObject({ maxWorkers: 5, codex, routing: originalRouting })
})

it('Gemini 本机和远程共用模型、沙箱、审批草稿，模型列表来自预览节点', async () => {
  server.cliRuntimes = { providers: [{ id: 'gemini', title: 'Gemini CLI', available: true, checkedAt,
    configuration: { model: true, sandbox: ['cli-default', 'enabled', 'disabled'], approvalMode: ['cli-default', 'default', 'auto_edit', 'yolo', 'plan'] },
    models: [{ slug: 'local-model', displayName: 'Local model' }], defaultModel: 'local-model' }] }
  const remote = node('alpha')
  remote.providers[1]!.models = [{ slug: 'remote-model', displayName: 'Remote model' }]
  remote.providers[1]!.defaultModel = 'remote-model'
  remote.providers[1]!.configuration = { model: true, sandbox: ['cli-default', 'enabled', 'disabled'], approvalMode: ['cli-default', 'default', 'auto_edit', 'yolo', 'plan'] }
  server.remoteNodes = [remote]
  await open()
  await click(zh.placementLocal)
  await click('Gemini CLI')
  expect([...field<HTMLSelectElement>(zh.geminiModel).options].map(option => option.value)).toEqual(['', 'auto', 'local-model'])
  await type(field<HTMLSelectElement>(zh.geminiModel), 'local-model')
  await type(field<HTMLSelectElement>(zh.geminiSandbox), 'enabled')
  await type(field<HTMLSelectElement>(zh.geminiApprovalMode), 'auto_edit')
  await click(zh.placementRemote)
  await click(all('.dt-node-head')[0]!)
  expect(field<HTMLSelectElement>(zh.geminiModel).value).toBe('local-model')
  expect([...field<HTMLSelectElement>(zh.geminiModel).options].map(option => option.value)).toEqual(['', 'auto', 'local-model', 'remote-model'])
  expect(field<HTMLSelectElement>(zh.geminiSandbox).value).toBe('enabled')
  expect(field<HTMLSelectElement>(zh.geminiApprovalMode).value).toBe('auto_edit')
  await type(field<HTMLSelectElement>(zh.geminiModel), 'remote-model')
  await type(field<HTMLSelectElement>(zh.geminiSandbox), 'disabled')
  await type(field<HTMLSelectElement>(zh.geminiApprovalMode), 'plan')
  await click(zh.save)
  expect(server.settings.executor.gemini).toEqual({ model: 'remote-model', sandbox: 'disabled', approvalMode: 'plan' })
  expect(server.settings.executor.routing.defaultTargetId).toBe('builtin-dsh')
})

it('Gemini 只显示节点声明的沙箱和审批选项，旧节点保留草稿并提示升级', async () => {
  const remote = node('alpha')
  remote.providers[1]!.configuration = { model: true, sandbox: ['cli-default', 'disabled'], approvalMode: ['cli-default', 'plan'] }
  server.remoteNodes = [remote, node('legacy')]
  await open()
  await click(zh.placementRemote)
  await click(all('.dt-node-head')[0]!)
  expect([...field<HTMLSelectElement>(zh.geminiSandbox).options].map(option => option.value)).toEqual(['cli-default', 'disabled'])
  expect([...field<HTMLSelectElement>(zh.geminiApprovalMode).options].map(option => option.value)).toEqual(['cli-default', 'plan'])
  await type(field<HTMLSelectElement>(zh.geminiApprovalMode), 'plan')
  await click(all('.dt-node-head')[1]!)
  expect(text()).toContain(zh.geminiConfigurationUnavailable)
  expect(field<HTMLSelectElement>(zh.geminiModel).disabled).toBe(true)
  expect(field<HTMLSelectElement>(zh.geminiSandbox).disabled).toBe(true)
  expect(field<HTMLSelectElement>(zh.geminiApprovalMode).disabled).toBe(true)
  expect(field<HTMLSelectElement>(zh.geminiApprovalMode).value).toBe('plan')
  await click(zh.save)
  expect(server.settings.executor.gemini?.approvalMode).toBe('plan')
})

it('路由中配置的未知 provider 保持可见且不会被自动替换', async () => {
  server.settings.executor.routing.targets.push({ id: 'third-party', kind: 'hosted-agent', providerId: 'third-party', nodeId: 'self', strategy: { kind: 'fixed' } })
  server.settings.executor.routing.defaultTargetId = 'third-party'
  await open()
  expect(all('.dt-routing-target').some(target => target.textContent?.includes('third-party'))).toBe(true)
  await type(field<HTMLInputElement>(zh.maxWorkers), '4')
  await click(zh.save)
  expect(server.settings.executor.routing.defaultTargetId).toBe('third-party')
})

it('模型草稿跨页面保留，放弃后恢复原值，浏览其他 CLI 不会修改派工', async () => {
  await open()
  await click(zh.placementLocal)
  await type(field<HTMLInputElement>(zh.codexModel), 'draft-model')
  await click('Gemini CLI')
  await remount(zh)
  await click(zh.placementLocal)
  expect(field<HTMLInputElement>(zh.codexModel).value).toBe('draft-model')
  await click(zh.discard)
  expect(field<HTMLInputElement>(zh.codexModel).value).toBe('')
  await type(field<HTMLInputElement>(zh.codexModel), 'cli-model')
  await click('Gemini CLI')
  await click(zh.save)
  expect(server.settings.executor).toMatchObject({ codex: { model: 'cli-model' } })
  expect(server.settings.executor.routing.defaultTargetId).toBe('builtin-dsh')
})

it('探测失败时保留已选 CLI，过期结果不可新增路由，下一次刷新后恢复', async () => {
  await open()
  await click(zh.placementLocal)
  await click('Gemini CLI')
  server.down = true
  await click(zh.acpCliRefresh)
  server.down = false
  expect(choice('gemini').disabled).toBe(true)
  expect(choice('gemini').getAttribute('aria-pressed')).toBe('true')
  expect(text()).toContain(zh.acpCliUnavailableHint)
  expect(enableSwitch(`Codex · ${zh.executionRoutingLocal}`).disabled).toBe(true)
  await click(zh.acpCliRefresh)
  expect(choice('gemini').disabled).toBe(false)
  expect(enableSwitch(`Codex · ${zh.executionRoutingLocal}`).disabled).toBe(false)
})

type Node = ApiResponse<'GET execution/remote-nodes'>[number]
function node(nodeId: string, status: Node['status'] = 'online'): Node {
  return {
    nodeId, status, hostname: nodeId, platform: 'linux', arch: 'x64', nodeIncarnation: 'u1', agentHostVersion: '1',
    connectedAt: checkedAt, lastSeenAt: checkedAt, activeAttempts: [],
    providers: ['qwen', 'gemini', 'opencode', 'third-party'].map(providerId => ({
      providerId, adapterVersion: '1.0', binaryPath: `/opt/${nodeId}/${providerId}`,
      probe: { runtimeId: `${providerId}-default`, state: providerId === 'qwen' ? 'missing' : 'available', adapterVersion: '1.0',
        configDigest: 'x', authentication: 'unknown', checkedAt, capabilities: {
          inputModes: ['next-turn'], inputEvidence: ['consumed'], resume: ['host-context'], reattach: false, cancellation: 'process-tree',
          toolBridges: ['mcp'], images: [], promptUpdate: 'next-turn', background: 'none', subagents: 'none', usage: [],
        } },
    })),
  }
}

it('按三层节点列出智能体，默认仅启用内置 DSH，本机与远端开关可独立启停并过滤离线/缺失/未知项', async () => {
  server.remoteNodes = [node('offline', 'offline'), node('alpha'), node('beta')]
  await open()
  expect(all('.dt-routing-target')).toHaveLength(1)
  expect(all('.dt-routing-target')[0]!.textContent).toContain(zh.executionRoutingBuiltin)
  expect(enableSwitch('Gemini CLI · offline').disabled).toBe(true)
  expect(enableSwitch(`Qwen Code · ${zh.executionRoutingLocal}`).disabled).toBe(true)
  expect(enableSwitch('third-party · alpha').disabled).toBe(true)
  await click(enableSwitch(`Gemini CLI · ${zh.executionRoutingLocal}`))
  await click(enableSwitch('Gemini CLI · alpha'))
  await click(enableSwitch('Gemini CLI · beta'))
  await click(zh.save)
  const targets = server.settings.executor.routing.targets
  expect(targets.slice(1)).toMatchObject(['self', 'alpha', 'beta'].map(nodeId => ({ nodeId, providerId: 'gemini' })))
  expect(new Set(targets.map(target => target.id)).size).toBe(4)
})

it('节点管理页保留 Studio 项目前缀，仅允许打开当前在线且支持预览的连接', async () => {
  const connection = '49834d86-b109-4aaf-8a03-3bbe3aec4722'
  server.remoteNodes = [{ ...node('node + /'), previewConnectionId: connection }, node('legacy'), { ...node('offline', 'offline'), previewConnectionId: connection }]
  await open()
  await click(zh.placementRemote)
  const buttons = all('.dt-node-summary > button.dt-btn') as HTMLButtonElement[]
  expect(buttons.map(item => item.disabled)).toEqual([false, true, true])
  const popup = vi.spyOn(window, 'open').mockReturnValue(null)
  const original = location.href
  try {
    for (const prefix of ['', '/panel/project-a']) {
      history.replaceState(null, '', prefix + '/#/settings')
      await click(buttons[0]!)
      expect(popup).toHaveBeenLastCalledWith(prefix + '/orchestrator/preview?nodeId=node+%2B+%2F&connection=' + connection, '_blank', 'noopener,noreferrer')
    }
    expect(document.querySelector('.dt-savebar')).toBeNull()
    expect(document.querySelector('.dt-node-card[data-open=true]')).toBeNull()
  } finally {
    history.replaceState(null, '', original)
    popup.mockRestore()
  }
})

it('预览远程节点与智能体不会创建草稿，显式设为默认目标后可重新加载', async () => {
  server.remoteNodes = [node('alpha'), node('beta')]
  await open()
  await click(zh.placementRemote)
  await click(all('.dt-node-head').find(button => button.textContent?.includes('alpha'))!)
  expect(choice('gemini').getAttribute('aria-pressed')).toBe('true')
  expect(choice('qwen').disabled).toBe(true)
  expect(choice('third-party').disabled).toBe(true)
  expect(text()).toContain(zh.acpCliUnknown)
  expect(text()).toContain('/opt/alpha/gemini')
  await click(all('.dt-node-head').find(button => button.textContent?.includes('beta'))!)
  await click(find('OpenCode', '.dt-node-card[data-selected=true] button'))
  expect(text()).toContain('/opt/beta/opencode')
  expect(text()).not.toContain(zh.codexModel)
  expect(text()).not.toContain(zh.claudeModel)
  expect(document.querySelector('.dt-savebar')).toBeNull()
  expect(server.settings.executor.routing.targets).toHaveLength(1)
  await click(enableSwitch('OpenCode · beta'))
  const radio = all('.dt-routing-target input[type=radio]')[1] as HTMLInputElement
  await click(radio)
  await click(zh.save)
  expect(server.settings.executor.routing.targets).toMatchObject([
    { kind: 'embedded-dsh' }, { kind: 'hosted-agent', nodeId: 'beta', providerId: 'opencode' },
  ])
  expect(server.settings.executor.routing.defaultTargetId).toBe(server.settings.executor.routing.targets[1]!.id)
  expect(server.settings.executor).not.toHaveProperty('driver')
  expect(server.settings.executor).not.toHaveProperty('nodeId')
  await remount(zh)
  await click(zh.placementLocal)
  await click('Gemini CLI')
  await click(zh.acpCliRefresh)
  const currentTarget = () => document.querySelector('.dt-routing-target:has(input:checked)')?.textContent
  expect(currentTarget()).toContain('OpenCode · beta')
  expect(document.querySelector('.dt-savebar')).toBeNull()
  await click(all('.dt-routing-target input[type=radio]')[0]!)
  expect(currentTarget()).toContain(zh.executionRoutingBuiltin)
  await click(zh.discard)
  expect(currentTarget()).toContain('OpenCode · beta')
  expect(server.requests.filter(req => req.path === 'settings/executor' && req.method === 'PUT')).toHaveLength(1)
})

it('按节点显示健康、模型和负载，路由配置只保存目标身份和策略', async () => {
  const primary = node('alpha')
  primary.hostname = 'Windows-01'
  primary.runningCount = 0
  primary.providers[1]!.defaultModel = 'gemini-pro'
  primary.providers[2]!.probe.authentication = 'required'
  server.remoteNodes = [primary, node('beta')]
  server.settings.executor.codex = { model: 'profile-model', reasoningEffort: '', sandbox: 'workspace-write' }
  await open()
  expect(enableSwitch('OpenCode · Windows-01').disabled).toBe(true)
  await click(enableSwitch('Gemini CLI · Windows-01'))
  await click(enableSwitch('Gemini CLI · beta'))
  await click(enableSwitch(`Codex · ${zh.executionRoutingLocal}`))
  const targets = () => all('.dt-routing-target').map(target => target.textContent)
  // Order follows hierarchy: built-in DSH, local Codex, Windows-01 Gemini, beta Gemini.
  expect(targets()[1]).toContain('profile-model')
  expect(targets()[2]).toContain('Windows-01')
  expect(targets()[2]).toContain('gemini-pro')
  expect(targets()[2]).toContain(zh.routingLoad.replace('{count}', '0'))
  expect(targets()[3]).toContain(zh.routingLoadUnknown)
  await click(zh.save)
  expect(server.settings.executor.routing.targets.find(t => t.kind === 'hosted-agent' && t.nodeId === 'alpha')).toEqual({
    id: expect.any(String), kind: 'hosted-agent', providerId: 'gemini', nodeId: 'alpha', strategy: { kind: 'fixed' },
  })
  primary.runningCount = 4
  primary.maxConcurrentAttempts = 4
  await remount()
  expect(targets()[2]).toContain('节点并发 4 / 4 · 已满')
  primary.status = 'offline'
  server.remoteNodes[1]!.providers[1]!.probe.authentication = 'required'
  await remount()
  expect(targets()[2]).toContain(zh['routingStatus.offline'])
  expect(targets()[2]).toContain(zh.routingLoadUnknown)
  expect(targets()[3]).toContain(zh['routingStatus.login'])
  await click(zh.allowInternalSubagents)
  expect(targets()[1]).toContain(zh['routingStatus.restricted'])
})

it('禁止内部子代理时，远端智能体同时受本机适配器和节点能力限制', async () => {
  const remote = node('alpha')
  remote.providers[0]!.providerId = 'claude-code'
  remote.providers[0]!.probe.state = 'available'
  remote.providers[0]!.probe.capabilities.subagents = 'uncontrolled'
  server.remoteNodes = [remote]
  await open()
  // The native Claude adapter needs native resume, even when the peer reports an available CLI.
  expect(enableSwitch('Claude Code · alpha').disabled).toBe(true)
  expect(enableSwitch('Claude Code · alpha').closest('.dt-routing-agent-off')?.textContent).toContain(zh['routingStatus.incompatible'])
  remote.providers[0]!.probe.capabilities.resume = ['native-session']
  await remount()
  expect(enableSwitch('Claude Code · alpha').disabled).toBe(false)
  await click(enableSwitch('Gemini CLI · alpha'))
  await click(enableSwitch('Claude Code · alpha'))
  await click(enableSwitch(`Claude Code · ${zh.executionRoutingLocal}`))
  await click(zh.allowInternalSubagents)
  const statuses = all('.dt-routing-target .dt-tag').map(tag => tag.textContent)
  expect(statuses).toEqual([zh['routingStatus.available'], zh['routingStatus.available'], zh['routingStatus.restricted'], zh['routingStatus.restricted']])
})

it('AI 派工显示当前研判模型的来源，缺少模型时提示回退，查看状态不会产生配置变更', async () => {
  server.settings.executor.routing.targets[0]!.strategy = { kind: 'natural-language', instruction: '负责文案' }
  server.dshDefaultModel = { provider: 'host', model: 'default', reasoningEffort: 'high' }
  const flow = () => document.querySelector('.dt-routing-flow')?.textContent
  await open()
  expect(flow()).toContain(zh.executionRoutingModelInherited.replace('{model}', 'host / default · high'))
  server.settings.eval.model = { provider: 'custom', model: 'selector' }
  await remount()
  expect(flow()).toContain(zh.executionRoutingModelConfigured.replace('{model}', 'custom / selector'))
  expect(flow()).not.toContain('host / default')
  server.settings.eval.model = server.dshDefaultModel = null
  await remount()
  expect(flow()).toContain(zh.executionRoutingModelMissing)
  expect(document.querySelector('.dt-savebar')).toBeNull()
  expect(server.requests.some(req => req.method === 'PUT')).toBe(false)
})

it('测试派工展示参与和排除原因，只提交模拟条件，修改表单后清除旧结果', async () => {
  server.dispatchPreview = { targetId: 'ui', kind: 'hosted-agent', providerId: 'claude-code', nodeId: 'win-01', model: 'sonnet',
    policyVersion: '1', selectedBy: 'policy', strategyInstruction: '适合前端', trace: { elapsedMs: 150, sources: ['feishu'],
      strength: 'inferred', requireImages: true, assessor: { source: 'inherited', provider: 'host', model: 'selector' }, candidates: [
        { targetId: 'ui', providerId: 'claude-code', nodeId: 'win-01' },
        { targetId: 'local', providerId: 'gemini', nodeId: 'self', excluded: 'images' },
      ] } }
  await open()
  await click(zh.dispatchPreview)
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.textContent).toContain(zh.dispatchPreviewHint)
  expect((find(zh.dispatchRun) as HTMLButtonElement).disabled).toBe(true)
  const request = field<HTMLTextAreaElement>(zh.dispatchRequest)
  await type(request, '前端任务')
  await type(field<HTMLInputElement>(zh.dispatchSource), 'feishu')
  await type(field<HTMLSelectElement>(zh.executionRoutingStrength), 'inferred')
  await click(zh.dispatchImages)
  await click(zh.dispatchRun)
  expect(server.requests.filter(req => req.method !== 'GET')).toEqual([{ method: 'POST', path: 'execution/dispatch-preview',
    body: { request: '前端任务', source: 'feishu', strength: 'inferred', requireImages: true } }])
  for (const value of ['Claude Code', 'win-01', '适合前端', 'host / selector', 'sonnet', '150 ms', zh.dispatchEligible, zh['routingStatus.images']]) {
    expect(dialog.textContent).toContain(value)
  }
  await type(request, '另一项任务')
  expect(dialog.textContent).not.toContain('150 ms')
  server.dispatchPreview = undefined
  await click(zh.dispatchRun)
  expect(dialog.textContent).toContain(zh.dispatchFailed)
  await click(dialog.querySelector<HTMLButtonElement>('.dt-modal-close')!)
  expect(document.querySelector('.dt-savebar')).toBeNull()
  await click(enableSwitch(`Codex · ${zh.executionRoutingLocal}`))
  expect((find(zh.dispatchPreview) as HTMLButtonElement).disabled).toBe(true)
  expect(text()).toContain(zh.dispatchUnsaved)
})

it('测试派工等待时禁止重复请求，关闭弹窗取消请求', async () => {
  await open()
  await click(zh.dispatchPreview)
  await type(field<HTMLTextAreaElement>(zh.dispatchRequest), '界面调整')
  const pending = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
  }))
  vi.mocked(fetch).mockImplementationOnce(pending)
  await click(zh.dispatchRun)
  const button = find(zh.dispatchRunning) as HTMLButtonElement
  expect(button.disabled).toBe(true)
  await click(button)
  expect(server.requests.filter(req => req.method === 'POST')).toEqual([])
  expect(pending).toHaveBeenCalledTimes(1)
  const signal = pending.mock.calls[0]![1]!.signal!
  expect(signal.aborted).toBe(false)
  await click(zh.cancel)
  expect(signal.aborted).toBe(true)
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})

it('工单展开派工记录只显示历史模型与实际回退原因，旧工单不补写历史', async () => {
  const ticket = server.ticketDetails.t1!
  ticket.executionRoute = { targetId: 'fallback', kind: 'embedded-dsh', policyVersion: 'v1', selectedBy: 'default', fallbackReason: 'output-truncated' }
  at({ page: 'execution', id: ticket.id })
  await mount()
  expect(text()).toContain(zh['executionRouteFallback.output-truncated'])
  expect(text()).not.toContain(zh.dispatchRecord)
  ticket.executionRoute.trace = { elapsedMs: 56, queueMs: 0, modelMs: 31, sources: ['github'], requireImages: false, strength: 'explicit',
    assessor: { source: 'configured', provider: 'old', model: 'frozen', reasoningEffort: 'high' },
    candidates: [{ targetId: 'local', nodeId: 'self', providerId: 'codex', excluded: 'probe-timeout' }] }
  await remount()
  expect(text()).toContain(zh['executionRouteFallback.output-truncated'])
  expect(text()).not.toContain('old / frozen')
  await click(zh.dispatchRecord)
  expect(text()).toContain('old / frozen · high')
  expect(text()).toContain(zh.dispatchQueued)
  expect(text()).toContain('31 ms')
  expect(text()).toContain('56 ms')
  expect(text()).toContain(zh['routingStatus.probe-timeout'])
})

it('按实际优先级显示规则，连续新增不重复，保护默认目标及规则引用，停用带策略智能体时二次确认', async () => {
  server.settings.executor.routing = { schemaVersion: 1, defaultTargetId: 'builtin', targets: [
    { id: 'builtin', kind: 'embedded-dsh', strategy: { kind: 'fixed' } },
    { id: 'cli', kind: 'hosted-agent', providerId: 'gemini', nodeId: 'self', strategy: { kind: 'natural-language', instruction: '适合前端任务' } },
  ], rules: [
    { id: 'low', priority: 10, match: { sources: ['github'] }, targetId: 'builtin' },
    { id: 'high', priority: 10_000, match: { sources: ['feishu'] }, targetId: 'cli' },
  ] }
  await open()
  const sources = () => all('.dt-routing-rule input').map(input => (input as HTMLInputElement).value)
  const builtinSwitch = () => disableSwitch(zh.executionRoutingBuiltin)
  const cliSwitch = () => disableSwitch(`Gemini CLI · ${zh.executionRoutingLocal}`)
  expect(sources()).toEqual(['feishu', 'github'])
  expect(builtinSwitch().disabled).toBe(true)
  expect(cliSwitch().disabled).toBe(true)
  await click(zh.executionRoutingAddRule)
  await click(zh.executionRoutingAddRule)
  await click(zh.executionRoutingAddRule)
  expect(sources()).toEqual(['', '', '', 'feishu', 'github'])
  await click(zh.save)
  const priorities = server.settings.executor.routing.rules.map(rule => rule.priority)
  expect(new Set(priorities).size).toBe(5)
  expect(priorities).toEqual([...priorities].sort((left, right) => right - left))
  await click(all('.dt-routing-rule button')[3]!)
  expect(cliSwitch().disabled).toBe(false)
  await click(cliSwitch())
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(zh.routingRemoveConfirmTitle)
  await click(zh.cancel)
  expect(all('.dt-routing-target')).toHaveLength(2)
  await click(cliSwitch())
  await click(zh.confirm)
  await click(zh.save)
  expect(server.settings.executor.routing.targets.map(target => target.id)).toEqual(['builtin'])
  expect(server.settings.executor.routing.rules.every(rule => rule.targetId === 'builtin')).toBe(true)
})

it('后端或旧草稿缺少 routing 字段时自动兜底为默认内置执行器且不崩溃', async () => {
  const executorWithoutRouting = { ...server.settings.executor } as Record<string, unknown>
  delete executorWithoutRouting.routing
  server.settings = { ...server.settings, executor: executorWithoutRouting as typeof server.settings.executor }
  await open()
  expect(all('.dt-routing-target')).toHaveLength(1)
  expect(all('.dt-routing-target')[0]!.textContent).toContain(zh.executionRoutingBuiltin)
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  await click(zh.save)
  expect(server.settings.executor.routing.defaultTargetId).toBe('builtin-dsh')
  expect(server.settings.executor.routing.rules).toEqual([])
})

it('执行器设置按 4 个子页签分栏展示，共用保存栏并在跨页签校验失败时自动切回对应页签', async () => {
  await open()
  const isSelected = (id: string) => document.getElementById(`dt-exec-tab-${id}`)?.getAttribute('aria-selected')
  const isHidden = (id: string) => document.getElementById(`dt-exec-panel-${id}`)?.hidden

  expect(isSelected('routing')).toBe('true')
  expect(isHidden('routing')).toBe(false)
  expect(isHidden('nodes')).toBe(true)
  expect(isHidden('governance')).toBe(true)
  expect(isHidden('environment')).toBe(true)

  await click(`${zh.executionPlacement} →`)
  expect(isSelected('nodes')).toBe('true')
  expect(isHidden('nodes')).toBe(false)

  await click(zh.executionTabGovernance)
  expect(isSelected('governance')).toBe('true')
  expect(isHidden('governance')).toBe(false)
  await click(zh.diagnosticEnabled)
  expect(document.querySelector('#dt-exec-tab-governance .dt-changed-dot')).not.toBeNull()

  await click(zh.executionTabEnvironment)
  expect(isSelected('environment')).toBe('true')
  expect(isHidden('environment')).toBe(false)
  expect(document.querySelector('.dt-savebar')).not.toBeNull()

  // With a required diagnostic model still empty inside governance, saving from another tab jumps back to governance.
  await click(zh.executionTabRouting)
  expect(isSelected('routing')).toBe('true')
  await click(zh.save)
  expect(isSelected('governance')).toBe('true')
  expect(isHidden('governance')).toBe(false)
  expect(server.requests.filter(req => req.path === 'settings/executor' && req.method === 'PUT')).toHaveLength(0)
})
