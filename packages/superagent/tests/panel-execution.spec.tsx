// @vitest-environment jsdom
// The Execution status, a Ticket, and the Execution settings.
import { act } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { SettingsSchema } from '../src/policy.ts'
import { usePanel, mount, remount, all, find, tab, click, type, text, field, at, settle } from './fixtures/panel.tsx'
import { MEMBER, server, ticketSummary, threadSummary } from './fixtures/panel-server.ts'

usePanel()
it('lists Tickets under Execution by who they wait on, with the Executor state and its pause as an action', async () => {
  server.tickets.open = [ticketSummary(), ticketSummary({ id: 't2', title: '执行中的工单', threads: [{ key: 'github:7',
    source: 'github', title: '#7 x', facts: { number: { value: '#7' }, autoMerge: { label: { zh: '自动合并', en: 'Auto-merge' },
      value: { zh: '已开启', en: 'on' } } } }] })]
  await mount()
  await click(zh['tab.execution'])
  expect(document.querySelector('.dt-status-title')?.textContent).toBe(zh.statusTitle)
  expect(server.requests.some(request => request.path === 'tickets?state=open&limit=20')).toBe(true)
  expect(text()).toContain(zh.executorRunning)
  expect(all('.dt-chip').map(chip => chip.textContent)).toContain('GitHub#7自动合并已开启')
  await click(zh.idleLabel)
  expect(server.requests.some(request => request.path === 'tickets?state=idle&limit=20')).toBe(true)
  expect(text()).toContain('执行器结束了当前回合')
  await click(zh['ticket.ended'])
  expect(text()).toContain('旧工单')
  expect(text()).toContain(zh['outcome.stopped'])
  expect(all('.dt-status-line .dt-lv').map(item => item.textContent)).toEqual(['执行中 2 / 3', '排队 0'])
  // The pause is its own action: an Execution settings draft started before it still saves.
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(tab(zh['tab.settings']).getAttribute('aria-selected')).toBe('true')
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['promptPart.runtime/work'])
  await type(field<HTMLInputElement>(zh.maxWorkers), '4')
  await click(tab(zh['tab.execution']))
  await click(zh.pauseProcessing)
  await click(zh.confirm)
  expect(server.requests.find(request => request.path === 'executor/pause')).toMatchObject({ method: 'POST', body: { paused: true } })
  expect(text()).toContain(zh.processingPaused)
  expect(find(zh.resumeProcessing).textContent).toBe(zh.resumeProcessing)
  await click(tab(zh['tab.settings']))
  await click(zh.save)
  expect(server.settings).toMatchObject({ paused: true, executor: { maxWorkers: 4 } })
})

it('stops an open Ticket from its page after confirmation', async () => {
  at({ page: 'overview' })
  await mount()
  await click('修复回归')
  await click(zh.stop)
  expect(server.requests.some(request => request.path.endsWith('/stop'))).toBe(false)
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('停止“修复回归”')
  await click(zh.confirm)
  expect(server.requests.some(request => request.path === 'tickets/t1/stop' && request.method === 'POST')).toBe(true)
})

it('only fetches the requested page of historical tickets and resets pagination on filter changes', async () => {
  server.tickets.ended = Array.from({ length: 21 }, (_, i) => ticketSummary({ id: `ended-${i}`, title: `历史工单-${i}` }))
  at({ page: 'execution', query: { filter: 'ended' } })
  await mount()
  expect(text()).toContain('历史工单-0')
  expect(text()).not.toContain('历史工单-20')
  await click('下一页')
  expect(text()).not.toContain('历史工单-0')
  expect(text()).toContain('历史工单-20')
  expect(server.requests.some(request => request.path === 'tickets?state=ended&limit=20&offset=20')).toBe(true)
  await click(zh.idleLabel)
  expect(server.requests.some(request => request.path === 'tickets?state=idle&limit=20')).toBe(true)
})

it('shows a Ticket with its stage, its Mandate details with the Trigger and Decision behind it, its Threads, and the rest behind disclosures', async () => {
  at({ page: 'overview' })
  await mount()
  await click(all('.dt-open').find(button => button.textContent === '修复回归')!)
  expect(document.querySelector('.dt-page-title h2')?.textContent).toBe('修复回归')
  // Progress is in the Channels and the Session, so the page has no report section.
  expect(all('.dt-section-title').map(title => title.querySelector('.dt-section-name')?.textContent)).toEqual(['授权详情', '未送达的输入', '订阅的线程'])
  expect(document.querySelector('.dt-status-line .dt-stage')?.textContent).toBe(zh.executingLabel)
  expect(document.querySelector('.dt-status-line .dt-stage .dt-spinner')).not.toBeNull()
  // A Thread this Ticket follows reads as subscribed on its page, though no other Ticket follows it.
  expect(all('.dt-list .dt-ticket .dt-stage').map(stage => stage.textContent)).toContain(zh.threadSubscribed)
  expect(all('.dt-list .dt-ticket .dt-stage').map(stage => stage.textContent)).not.toContain(zh.threadUnsubscribed)
  expect(all('.dt-status-line .dt-lv').map(item => item.textContent)).toEqual(['授权 明确', '发起 飞书 · Alice', expect.stringMatching(/^更新 /)])
  for (const expected of ['修复登录页回归', '点名方式@ 智能体', '名单里的人明确请求，由主 Session 接单', '未送达：等待派工运行',
    'Alice：顺便改标题']) expect(text()).toContain(expected)
  expect(all('.dt-chip').map(chip => chip.textContent)).toContain('飞书团队群')
  await click(zh['term.channel'])
  expect(all('.dt-disclosure-body a').map(link => [link.textContent, link.getAttribute('href')])).toEqual([['飞书消息',
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_1'], ['GitHub #42', 'https://github.com/acme/widgets/issues/42']])
  await click(zh['term.environment'])
  expect(all('.dt-disclosure-body .dt-table tr').map(row => row.textContent)).toEqual(['DSH_SUPERAGENT_DIR/w/t1',
    'DSH_SUPERAGENT_GITHUB_NUMBER—'])
  await click(document.querySelector<HTMLElement>('.dt-trigger-link')!)
  expect(tab(zh['tab.trigger']).getAttribute('aria-selected')).toBe('true')
})

it('reports a missing Ticket instead of rendering an empty page', async () => {
  at({ page: 'execution', id: 'missing' })
  await mount()
  expect(document.querySelector('.dt-hint')?.textContent).toBe(zh.ticketNotFound)
})

it('links a question to its Channel, folds consecutive automated messages among Inputs, and shows field explanations in a hover tooltip',
  async () => {
  const ci = (id: string, at: string, failed: number) => ({ id, kind: 'trigger' as const, triggerId: `c${id}`, at, delivered: true,
    trigger: { id: `c${id}`, actor: { source: 'github', id: '' }, human: false,
      preview: `CI of PR #42 at abc1234: 10 checks, ${failed} failed, 0 running.`, thread: 'github:42' } })
  const t1 = server.ticketDetails.t1!
  const { attention, attentions, attentionCount } = ticketSummary({ attention: { id: 'q1', question: '需要确认按钮颜色' },
    reply: t1.channels[0] })
  server.ticketDetails.t1 = { ...t1, stage: 'person', action: 'answer', attention, attentions, attentionCount, inputs: [ci('i3',
    '2026-09-22T00:06:00Z', 1), ci('i2', '2026-09-22T00:05:00Z', 0)] }
  at({ page: 'overview' })
  await mount()
  await click(all('.dt-open').find(button => button.textContent === '修复回归')!)
  expect(all('.dt-banner a').map(link => [link.textContent, link.getAttribute('href')])).toEqual([['去飞书回答',
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_1']])
  await click('输入记录 · 2')
  expect(all('.dt-disclosure-body .dt-row-title').map(title => title.textContent)).toEqual(['自动通知：CI of PR #42 at abc1234: 10 checks, 1 failed, 0 running.'])
  await click('同一发送者之前还有 1 条自动消息')
  expect(text()).toContain('CI of PR #42 at abc1234: 10 checks, 0 failed, 0 running.')
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(text()).not.toContain('到期后记为未完成')
  const tip = field(zh.evalTimeout).closest('.dt-field')!.querySelector<HTMLElement>('.dt-info')!
  await act(async () => { tip.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
  expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('到期后记为未完成')
  expect(tip.closest('.dt-field')!.textContent).not.toContain('到期后记为未完成')
  await act(async () => { tip.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })) })
  expect(document.querySelector('[role="tooltip"]')).toBeNull()
})

it('shows every pending question with a total, text options and its own source link, escaping labels and raw HTML', async () => {
  const t1 = server.ticketDetails.t1!
  const attentions = [
    { id: 'q1', question: '**确认颜色** <script>window.unwanted = true</script>',
      options: [{ id: 'red', label: '<img src=x onerror="window.unwanted = true">' }, { id: 'blue', label: '蓝色' }],
      reply: t1.channels[0] },
    { id: 'q2', question: '确认仓库分支', options: [{ id: 'dev', label: '开发分支' }], reply: t1.channels[1] },
    { id: 'q3', question: '来源已丢失的问题' },
  ]
  const pending = ticketSummary({ attentions, note: { text: '确认颜色', error: false } }, { stage: 'person', action: 'answer' })
  server.person = [pending]
  server.ticketDetails.t1 = { ...t1, stage: 'person', action: 'answer', attention: pending.attention,
    attentions: pending.attentions, attentionCount: pending.attentionCount }
  at({ page: 'overview' })
  await mount()
  expect(all('.dt-ticket-meta .dt-tag').map(tag => tag.textContent)).toContain('共 3 个问题')
  await click(all('.dt-open').find(button => button.textContent === '修复回归')!)
  const heading = all('.dt-section-title').find(title => title.textContent === `${zh.attentionTitle}3`)
  expect(heading).toBeDefined()
  expect(all('.dt-banner')).toHaveLength(3)
  expect(all('.dt-banner strong').map(item => item.textContent)).toEqual(['确认颜色'])
  expect(all('.dt-banner .dt-banner-label').map(item => item.textContent)).toEqual(['问题 1：', '问题 2：', '问题 3：'])
  expect(all('.dt-banner [aria-label="可选回答"] li').map(item => item.textContent)).toEqual([
    'red：<img src=x onerror="window.unwanted = true">', 'blue：蓝色', 'dev：开发分支',
  ])
  expect(all('.dt-banner a').map(link => [link.textContent, link.getAttribute('href')])).toEqual([
    ['去飞书回答', t1.channels[0]!.url], ['去GitHub回答', t1.channels[1]!.url],
  ])
  expect(document.querySelector('.dt-banner img, .dt-banner script')).toBeNull()
  expect((window as unknown as { unwanted?: boolean }).unwanted).toBeUndefined()
  await remount(en)
  expect(all('.dt-section-title').some(title => title.textContent === `${en.attentionTitle}3`)).toBe(true)
  expect(all('.dt-banner .dt-banner-label').map(item => item.textContent)).toEqual(['Question 1: ', 'Question 2: ', 'Question 3: '])
  expect(all('.dt-banner a').map(link => link.textContent)).toEqual(['Answer in Feishu', 'Answer in GitHub'])
})

it('offers a Ticket awaiting review its review place and Session in the page head', async () => {
  const t1 = server.ticketDetails.t1!
  server.ticketDetails.t1 = { ...t1, stage: 'person', action: 'review', threads: [threadSummary(),
    { ...threadSummary({ key: 'github:42', source: 'github', title: '#42 Fix login' }), url: 'https://github.com/acme/widgets/pull/42' }] }
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(document.querySelector('.dt-status-line .dt-stage')?.textContent).toBe(zh['stage.review'])
  expect(all('.dt-page-head a').map(link => [link.textContent, link.getAttribute('href')])).toEqual([['打开 GitHub 原文',
    'https://github.com/acme/widgets/pull/42']])
})

it('keeps what a person types in the Execution settings, converting it once on save', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const blocked = () => field<HTMLInputElement>(zh.blockedCommands), root = () => field<HTMLInputElement>(zh.executionDirectory),
    workers = () => field<HTMLInputElement>(zh.maxWorkers)
  // A separator typed before the next command, a space inside a path and a cleared number stay as typed.
  await type(blocked(), 'gh-personal ')
  expect(blocked().value).toBe('gh-personal ')
  await type(blocked(), 'gh-personal, gh-other')
  await type(root(), '/srv/my work ')
  expect(root().value).toBe('/srv/my work ')
  await type(workers(), '')
  expect(workers().value).toBe('')
  await type(workers(), '2')
  await click(zh.save)
  expect(server.requests.find(request => request.path === 'settings/executor')?.body).toMatchObject({ value: { blockedCommands: ['gh-personal', 'gh-other'], directory: '/srv/my work ', maxWorkers: 2 } })
  expect(server.settings.executor).toMatchObject({ blockedCommands: ['gh-personal', 'gh-other'], directory: '/srv/my work', maxWorkers: 2 })
})

it('enables and locks the gate for manual review and keeps it enabled when allowing main review again', async () => {
  at({ page: 'settings', query: { group: 'execution' } })
  await mount()
  await click(zh.executionTabGovernance)
  const gate = () => find(zh.reviewGate) as HTMLButtonElement
  expect(gate().getAttribute('aria-checked')).toBe('false')
  await click(zh.manualReviewOnly)
  expect(gate().getAttribute('aria-checked')).toBe('true')
  expect(gate().disabled).toBe(true)
  await click(zh.save)
  expect(server.settings.executor).toMatchObject({ reviewGate: true, manualReviewOnly: true })
  await click(zh.manualReviewOnly)
  expect(gate().disabled).toBe(false)
  await click(zh.save)
  expect(server.settings.executor).toMatchObject({ reviewGate: true, manualReviewOnly: false })
})

it('requires a dedicated semantic Watchdog model, persists its budget and clears it on disable without changing the Worker', async () => {
  at({ page: 'settings', query: { group: 'execution' } })
  await mount()
  const watchdog = (name: string) => document.querySelector<HTMLInputElement>(`input[list="dt-watchdog-model-${name}s"]`)!
  const worker = () => document.querySelector<HTMLInputElement>('input[list="dt-worker-model-providers"]')!
  const saves = () => server.requests.filter(request => request.path === 'settings/executor' && request.method === 'PUT')
  expect(find(zh.diagnosticEnabled).getAttribute('aria-checked')).toBe('false')
  expect(worker().required).toBe(false)
  expect(worker().placeholder).toBe(zh.modelInherit)
  await click(zh.diagnosticEnabled)
  expect(text()).toContain(zh.diagnosticModelHint)
  expect(watchdog('provider').placeholder).not.toBe(zh.modelInherit)
  expect(watchdog('model').required).toBe(true)
  expect(watchdog('effort').required).toBe(false)
  await click(zh.save)
  expect(saves()).toHaveLength(0)
  await type(watchdog('provider'), 'worker-provider')
  await type(watchdog('model'), '  ')
  await click(zh.save)
  expect(saves()).toHaveLength(0)
  await type(watchdog('model'), 'worker-model')
  await type(field<HTMLInputElement>(zh.diagnosticLimit), '7')
  await click(zh.save)
  expect(server.settings.executor.semanticWatchdog).toEqual({ enabled: true, dailyLimit: 7,
    model: { provider: 'worker-provider', model: 'worker-model' } })
  expect(server.settings.executor.model).toBeNull()
  await remount(en)
  expect(find(en.diagnosticEnabled).getAttribute('aria-checked')).toBe('true')
  expect(watchdog('model').value).toBe('worker-model')
  expect(field<HTMLInputElement>(en.diagnosticLimit).value).toBe('7')
  await click(en.diagnosticEnabled)
  await click(en.save)
  expect(saves().at(-1)?.body).toMatchObject({ value: { semanticWatchdog: null } })
  expect(server.settings.executor.semanticWatchdog).toBeUndefined()
  await remount()
  await click(zh.diagnosticEnabled)
  expect(watchdog('model').value).toBe('')
  expect(field<HTMLInputElement>(zh.diagnosticLimit).value).toBe('12')
})

it('edits several direct AgentHost connections, keeps saved tokens write-only, and routes live status by saved URL', async () => {
  server.settings = SettingsSchema.parse({ ...server.settings, executor: { ...server.settings.executor, remoteServer: {
    enabled: true, mode: 'client', serverEnabled: false, clientEnabled: true, host: '127.0.0.1', port: 19830, tokens: [],
    clients: [
      { url: 'ws://agent-one:19840/ws/nodes', token: 'saved-secret-one' },
      { url: 'wss://agent-two.example/ws/nodes?zone=west', token: 'saved-secret-two' },
    ],
  } } })
  server.directClients = [
    { index: 0, state: 'online', nodeId: 'worker-one' },
    { index: 1, state: 'conflict', nodeId: 'worker-two' },
  ]
  at({ page: 'settings', query: { group: 'execution' } })
  await mount()
  await click(zh.placementRemote)
  expect(all('.dt-direct-client')).toHaveLength(2)
  expect(all('.dt-direct-client input[type="password"]').map(input => (input as HTMLInputElement).value)).toEqual(['', ''])
  expect(all('.dt-direct-client input[type="password"]').map(input => (input as HTMLInputElement).placeholder))
    .toEqual([zh.remoteClientKeepToken, zh.remoteClientKeepToken])
  expect(all('.dt-direct-client .dt-tag').map(tag => tag.textContent)).toEqual(['在线 · worker-one', '节点 ID 冲突 · worker-two'])
  expect(text()).not.toContain('saved-secret-one')
  expect(text()).not.toContain('saved-secret-two')

  const secondToken = all('.dt-direct-client input[type="password"]')[1] as HTMLInputElement
  await type(secondToken, 'replacement-secret-two')
  const secondSwitch = all('.dt-direct-client [role="switch"]')[1]!
  await click(secondSwitch)
  await click(zh.remoteClientAdd)
  const added = all('.dt-direct-client')[2]!
  const addedInputs = [...added.querySelectorAll<HTMLInputElement>('input')]
  await type(addedInputs.find(input => input.type === 'text')!, 'ws://agent-three:19840/ws/nodes')
  await type(addedInputs.find(input => input.type === 'password')!, 'new-secret-three')
  await settle()

  const draft = [...Array(sessionStorage.length)].map((_, index) => sessionStorage.getItem(sessionStorage.key(index)!) ?? '').join('\n')
  expect(draft).not.toContain('replacement-secret-two')
  expect(draft).not.toContain('new-secret-three')
  await click(zh.save)

  const savedRequest = server.requests.filter(request => request.path === 'settings/executor' && request.method === 'PUT').at(-1)
  expect(JSON.stringify(savedRequest?.body)).not.toContain('saved-secret')
  expect(savedRequest?.body).toMatchObject({ value: { remoteServer: { clients: [
    { url: 'ws://agent-one:19840/ws/nodes', enabled: true },
    { url: 'wss://agent-two.example/ws/nodes?zone=west', token: 'replacement-secret-two', enabled: false },
    { url: 'ws://agent-three:19840/ws/nodes', token: 'new-secret-three', enabled: true },
  ] } } })
  const savedRemote = server.settings.executor.remoteServer!
  expect(savedRemote.clients?.[0]?.token).toBe('saved-secret-one')
  expect(savedRemote.endpointUrl).toBe('')
  expect(savedRemote.clientToken).toBe('')
  expect(savedRemote.clients?.map(client => client.url)).toEqual([
    'ws://agent-one:19840/ws/nodes', 'wss://agent-two.example/ws/nodes?zone=west', 'ws://agent-three:19840/ws/nodes',
  ])
})

it('migrates a legacy single direct endpoint without exposing its saved token and rejects duplicate client addresses', async () => {
  server.settings = SettingsSchema.parse({ ...server.settings, executor: { ...server.settings.executor, remoteServer: {
    enabled: true, mode: 'client', serverEnabled: false, clientEnabled: true,
    endpointUrl: 'ws://legacy-agent:19840/ws/nodes', clientToken: 'legacy-secret',
  } } })
  at({ page: 'settings', query: { group: 'execution' } })
  await mount()
  await click(zh.placementRemote)
  expect(all('.dt-direct-client')).toHaveLength(1)
  expect((all('.dt-direct-client input[type="password"]')[0] as HTMLInputElement).value).toBe('')
  expect(field<HTMLInputElement>(zh.remoteClientEndpoint).value).toBe('ws://legacy-agent:19840/ws/nodes')
  await click(zh.remoteClientAdd)
  const secondUrl = all('.dt-direct-client')[1]!.querySelector<HTMLInputElement>('input')!
  await type(secondUrl, 'WS://LEGACY-AGENT:19840/ws/nodes')
  expect(all('.dt-direct-client [role="alert"]').map(item => item.textContent)).toEqual([
    zh.remoteClientDuplicate, zh.remoteClientDuplicate,
  ])
  await click(zh.save)
  expect(server.requests.some(request => request.path === 'settings/executor' && request.method === 'PUT')).toBe(false)
  expect(text()).toContain(zh.remoteClientDuplicate)
  expect(text()).not.toContain('legacy-secret')
  await type(secondUrl, 'ws://other-agent:19840/ws/nodes')
  await click(zh.save)
  expect(server.settings.executor.remoteServer).toMatchObject({ endpointUrl: '', clientToken: '', clients: [
    { url: 'ws://legacy-agent:19840/ws/nodes', token: 'legacy-secret' }, { url: 'ws://other-agent:19840/ws/nodes' },
  ] })
  expect(JSON.stringify(server.requests)).not.toContain('legacy-secret')
})

it('keeps direct connections by address through removal, stops carrying tokens to new hosts and clears the final entry', async () => {
  server.settings = SettingsSchema.parse({ ...server.settings, executor: { ...server.settings.executor, remoteServer: {
    clientEnabled: true, clients: [
      { url: 'ws://agent-one/ws/nodes', token: 'saved-one', enabled: false },
      { url: 'ws://agent-two/ws/nodes', token: 'saved-two' },
      { url: 'ws://agent-three/ws/nodes', token: 'saved-three' },
    ],
  } } })
  server.directClients = [{ index: 1, state: 'online', nodeId: 'worker-two' }]
  at({ page: 'settings', query: { group: 'execution' } })
  await mount()
  await click(zh.placementRemote)
  await click('删除连接 1')
  expect(all('.dt-direct-client')[0]!.textContent).toContain('worker-two')
  await type(field<HTMLInputElement>(zh.remoteClientEndpoint), 'ws://new-host/ws/nodes')
  expect(all('.dt-direct-client')[0]!.textContent).not.toContain('worker-two')
  await click(all('.dt-direct-client input[type="checkbox"]')[0]!)
  await click(zh.save)
  expect(server.settings.executor.remoteServer?.clients).toEqual([
    { url: 'ws://new-host/ws/nodes', enabled: true }, { url: 'ws://agent-three/ws/nodes', token: '', enabled: true },
  ])
  await click('删除连接 1')
  await click('删除连接 1')
  await click(zh.save)
  expect(server.settings.executor.remoteServer?.clients).toEqual([])
})

it('retains the first direct connection even with the global switch off', async () => {
  at({ page: 'settings', query: { group: 'execution' } })
  await mount()
  await click(zh.placementRemote)
  await click(zh.remoteClientAdd)
  await type(field<HTMLInputElement>(zh.remoteClientEndpoint), 'ws://first-host/ws/nodes')
  await click(zh.save)
  expect(server.settings.executor.remoteServer).toMatchObject({ clientEnabled: false, clients: [{ url: 'ws://first-host/ws/nodes' }] })
})

it('says why an Input was not delivered on its Ticket\'s page, in either language', async () => {
  const t1 = server.ticketDetails.t1!
  server.ticketDetails.t1 = { ...t1, stage: 'person', action: 'delivery', deliveryError: 'feishu: message recalled' }
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(document.querySelector('.dt-status-line .dt-stage')?.textContent).toBe(zh['stage.delivery'])
  expect(document.querySelector('.dt-banner.dt-danger')?.textContent).toBe(`${zh.deliveryFailedPrefix}feishu: message recalled`)
  expect(text()).toContain(zh.inputRetryHint)
  expect(text()).not.toContain(zh.inputWaitingHint)
  expect(document.querySelector('.dt-status-line')?.textContent).toMatch(/9月\d+日/)
  await remount(en)
  expect(document.querySelector('.dt-status-line')?.textContent).toMatch(/Sep \d+/)
  expect(document.querySelector('.dt-status-line .dt-stage')?.textContent).toBe(en['stage.delivery'])
  expect(document.querySelector('.dt-banner.dt-danger')?.textContent).toBe(`${en.deliveryFailedPrefix}feishu: message recalled`)
  expect(text()).toContain(en.inputRetryHint)
})

it('tells a Ticket or Thread that does not exist from a dsh-superagent that is not answering', async () => {
  at({ page: 'execution', id: 't9' })
  await mount()
  expect(text()).toContain(zh.ticketNotFound)
  // While dsh-superagent restarts, DSH's web server answers every route with an empty 404.
  at({ page: 'execution', id: 't1' })
  server.down = true
  await remount()
  expect(text()).not.toContain(zh.ticketNotFound)
  expect(text()).toContain(zh.hostNotRunning)
  at({ page: 'trigger', id: 'feishu:oc_1:om_root' })
  await remount()
  expect(text()).not.toContain(zh.threadNotFound)
  expect(text()).toContain(zh.hostNotRunning)
})

it('gives a Ticket a bot\'s message started its basis, marks a Thread it follows for context, and an Input it handed back', async () => {
  const t1 = server.ticketDetails.t1!
  server.ticketDetails.t1 = { ...t1, mandate: { ...t1.mandate, strength: 'inferred', basis: { via: 'bot', sender: '评审机器人',
    observation: { mode: 'auto' } } },
  basis: { facts: [{ name: 'sender', value: '评审机器人' }, { name: 'bot' }, { name: 'mode', value: 'auto' }], legacy: false },
  threads: [threadSummary(), { ...threadSummary({ key: 'github:7', title: '#7 相关 Issue' }), context: true }],
  inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'e2', at: '2026-09-22T00:03:00Z', delivered: true, trigger: { id: 'e2',
    actor: { source: 'feishu', id: MEMBER, name: { zh: 'Alice', en: 'Alice' } }, human: true, preview: '顺便加一个页面',
    thread: 'feishu:oc_1:om_root', handback: { reason: 'Asks for a new page', at: '2026-09-22T00:05:00Z' } } }] }
  at({ page: 'execution', id: 't1' })
  await mount()
  const facts = () => all('.dt-kv > div').map(row => [row.querySelector('dt')?.textContent, row.querySelector('dd')?.textContent])
  expect(facts()).toEqual(expect.arrayContaining([[zh['basis.sender'], '评审机器人'], [zh['basis.bot'], zh.yes], [zh['basis.mode'], zh['mode.auto']]]))
  expect(all('.dt-list .dt-ticket').map(row => row.querySelector('.dt-tag')?.textContent)).toEqual([undefined, zh.contextOnly])
  await click(zh.inputRecorded.replace('{count}', '1'))
  expect(text()).toContain('已交回评估：Asks for a new page')
  await remount(en)
  expect(facts()).toEqual(expect.arrayContaining([[en['basis.bot'], en.yes]]))
  expect(all('.dt-list .dt-ticket').map(row => row.querySelector('.dt-tag')?.textContent)).toEqual([undefined, en.contextOnly])
  await click(en.inputRecorded.replace('{count}', '1'))
  expect(text()).toContain('Handed back for an Eval: Asks for a new page')
})

it('words an ended Ticket by its outcome, on its row and its page, with a person\'s reason after it', async () => {
  const fields = { id: 't3', title: '已合并的工单', state: 'ended' as const, actions: { retry: false, stop: false },
    ended: { at: '2026-09-21T00:00:00Z', by: 'executor' as const, outcome: 'merged' as const } }
  server.tickets.ended = [ticketSummary(fields, { stage: 'ended' }), ...server.tickets.ended]
  server.ticketDetails.t3 = { ...server.ticketDetails.t1!, ...fields, stage: 'ended' }
  await mount()
  await click(zh['tab.execution'])
  await click(zh['ticket.ended'])
  expect(all('.dt-ticket-stage').map(stage => stage.textContent)).toEqual([zh['outcome.merged'], zh['outcome.stopped']])
  await click('已合并的工单')
  expect(document.querySelector('.dt-status-line .dt-stage')?.textContent).toBe(zh['outcome.merged'])
  expect(text()).toContain(zh['outcome.merged'])
  expect(text()).not.toContain('执行器结束')
  server.ticketDetails.t3 = { ...server.ticketDetails.t3, ended: { at: '2026-09-21T00:00:00Z', by: 'human', outcome: 'stopped',
    reason: '不需要了' } }
  await remount(en)
  expect(all('.dt-hint').map(hint => hint.textContent).find(line => line?.includes(en['outcome.stopped']))).toMatch(/Stopped by a person: 不需要了$/)
})

it('sends one stop for a double click on Confirm', async () => {
  at({ page: 'execution', id: 't1' })
  await mount()
  await click(zh.stop)
  const confirm = find(zh.confirm)
  await act(async () => { confirm.click(); confirm.click() })
  expect(server.requests.filter(request => request.path === 'tickets/t1/stop')).toHaveLength(1)
})

it('probes each selected runtime only once on manual refresh and resumes cached polling', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  at({ page: 'settings', query: { group: 'execution' } })
  await mount()
  const check = async (endpoint: string) => {
    const path = `execution/${endpoint}`
    const requests = () => server.requests.map(request => request.path).filter(item => item.startsWith(path))
    const start = requests().length
    await click(zh.codexRecheck)
    expect(requests().slice(start)).toEqual([`${path}?refresh=1`])
    await act(async () => { await vi.advanceTimersByTimeAsync(5100) })
    await settle()
    expect(requests().slice(start)).toEqual([`${path}?refresh=1`, path])
  }
  await click(zh.placementRemote)
  await check('remote-nodes')
  await click(zh.placementLocal)
  await click(zh.driverCodex)
  await check('provider-runtimes')
  await click(zh.driverClaude)
  await check('provider-runtimes')
})

it('links built-in DSH tickets to both native session & workspace, hosted Codex tickets to Workspaces tab, and supports Codex reasoningEffort', async () => {
  server.ticketDetails.t5 = {
    ...server.ticketDetails.t1!,
    id: 't5',
    title: 'Hosted Codex Ticket',
    sessionId: '',
    directory: '/w/t5',
    executor: { kind: 'hosted-agent', providerId: 'codex', placement: 'local' },
  }
  server.workspaces = {
    categories: [
      { key: 'embedded-dsh:local:dsh', kind: 'embedded-dsh', providerId: 'dsh', placement: 'local', count: 1 },
      { key: 'hosted-agent:local:codex', kind: 'hosted-agent', providerId: 'codex', placement: 'local', count: 1 },
    ],
    items: [
      {
        ticketId: 't1',
        ticketTitle: '修复回归',
        directory: '/w/t1',
        worktreeName: 'fix-regression',
        state: 'open',
        stage: 'working',
        updatedAt: '2026-09-23T00:00:00Z',
        executor: { kind: 'embedded-dsh', providerId: 'dsh', placement: 'local' },
        sessions: [{
          id: 'worker-t1', kind: 'dsh-session', attemptNumber: 1, assignmentId: 'a1', state: 'running',
          nativeThreadId: 'worker-t1', createdAt: '2026-09-23T00:00:00Z',
        }],
      },
      {
        ticketId: 't5',
        ticketTitle: 'Hosted Codex Ticket',
        directory: '/w/t5',
        worktreeName: 'hosted-codex',
        state: 'open',
        stage: 'working',
        updatedAt: '2026-09-23T00:01:00Z',
        executor: { kind: 'hosted-agent', providerId: 'codex', placement: 'local' },
        sessions: [{
          id: 'att-5', kind: 'hosted-attempt', attemptNumber: 1, assignmentId: 'a5', state: 'idle',
          nativeThreadId: 'uuid-codex-5', createdAt: '2026-09-23T00:01:00Z',
        }],
      },
    ],
  }
  server.transcripts = {
    t1: {
      entries: [
        { id: 'd1', at: '2026-09-23T00:00:00Z', role: 'assistant', text: 'DSH worker inspected regression' },
      ],
    },
    t5: {
      entries: [
        { id: 'e1', at: '2026-09-23T00:00:00Z', role: 'system', text: 'Turn started: t1' },
        { id: 'e2', at: '2026-09-23T00:01:00Z', role: 'assistant', text: 'Patched the failing check' },
      ],
    },
  }

  // Built-in DSH ticket exposes both Open DSH Session and Workspace session buttons.
  at({ page: 'execution', id: 't1' })
  await mount()
  expect(text()).toContain(zh.openBuiltinSession)
  expect(text()).toContain(zh.openWorkspaceSession)

  // Hosted Codex ticket exposes Open workspace and navigates directly to Workspaces tab.
  at({ page: 'execution', id: 't5' })
  await remount(zh)
  expect(text()).not.toContain(zh.openBuiltinSession)
  expect(text()).toContain(zh.openWorkspace)
  await click(zh.openWorkspace)
  expect(tab(zh['tab.workspaces']).getAttribute('aria-selected')).toBe('true')
  expect(document.querySelector('.dt-ws-detail .dt-open')).toBeNull()
  const workspaceExecutorLabel = zh.workspaceExecutorOther.replace('{provider}', 'Codex').replace('{placement}', zh['placement.local'])
  expect(text()).toContain(workspaceExecutorLabel)
  expect(text()).toContain('Patched the failing check')
  expect(server.requests.some(r => r.path === 'workspaces?ticketId=t5')).toBe(true)
  expect(server.requests.some(r => r.path === 'tickets/t5/transcript?attemptId=att-5')).toBe(true)

  // Clicking another workspace card selects it inside Workspaces instead of navigating away.
  await click(all('.dt-ws-card-btn').find(el => el.textContent?.includes('修复回归'))!)
  expect(tab(zh['tab.workspaces']).getAttribute('aria-selected')).toBe('true')
  expect(text()).toContain('DSH worker inspected regression')
  expect(server.requests.some(r => r.path === 'tickets/t1/transcript')).toBe(true)

  // Switching executor category filters out non-matching workspaces and updates the active detail view.
  await click(find(`${workspaceExecutorLabel} (1)`, '.dt-filters button'))
  expect(all('.dt-ws-card')).toHaveLength(1)
  expect(text()).toContain('Patched the failing check')
  expect(text()).not.toContain('DSH worker inspected regression')

  const originalRouting = structuredClone(server.settings.executor.routing)
  await click(zh['tab.settings'])
  await click(find(zh['settingsGroup.execution'], '.dt-settings-link'))
  expect(text()).toContain(zh.placementEmbedded)
  expect(text()).toContain(zh.placementLocal)
  expect(text()).toContain(zh.placementRemote)
  await click(zh.placementRemote)
  expect(text()).toContain(zh.remoteNodesEmpty)
  await click(zh.placementLocal)
  await click(zh.driverCodex)
  expect(text()).toContain(zh.codexRuntime)
  expect(text()).toContain('codex-cli 0.174.0')
  expect(text()).not.toContain('Codex 可执行文件')
  expect(text()).toContain(zh.codexModel)
  expect(text()).toContain(zh.codexReasoningEffort)
  expect(Array.from(field<HTMLInputElement>(zh.codexModel).list!.options, option => option.value)).toEqual(['gpt-5-codex', 'o4-mini'])
  await type(field<HTMLInputElement>(zh.codexModel), 'gpt-5-codex')
  await type(field<HTMLInputElement>(zh.codexReasoningEffort), 'high')
  await click(zh.save)
  expect(server.requests.find(r => r.path === 'settings/executor' && r.method === 'PUT')?.body).toMatchObject({
    value: { routing: originalRouting },
  })
  expect(server.settings.executor.codex).toEqual({ model: 'gpt-5-codex', reasoningEffort: 'high' })

  // Switch settings to Claude Code driver and verify runtime probe, model list, effort level, and permissionMode saving.
  await click(zh.driverClaude)
  expect(text()).toContain(zh.claudeRuntime)
  expect(text()).toContain('2.1.0 (Claude Code)')
  expect(text()).toContain(zh.claudeModel)
  expect(text()).toContain(zh.claudeEffort)
  expect(text()).toContain(zh.claudePermissionMode)
  expect(Array.from(field<HTMLInputElement>(zh.claudeModel).list!.options, option => option.value)).toEqual(['sonnet', 'opus', 'haiku'])
  expect(Array.from(field<HTMLInputElement>(zh.claudeEffort).list!.options, option => option.value)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  await type(field<HTMLInputElement>(zh.claudeModel), 'opus')
  await type(field<HTMLInputElement>(zh.claudeEffort), 'high')
  await click('acceptEdits')
  await click(zh.allowInternalSubagents)
  await click(zh.save)
  const claudePut = server.requests.filter(r => r.path === 'settings/executor' && r.method === 'PUT').at(-1)
  expect(claudePut?.body).toMatchObject({
    value: { routing: originalRouting, allowInternalSubagents: false, claude: { model: 'opus', effort: 'high', permissionMode: 'acceptEdits' } },
  })
})

it('renders Workspaces header without raw host stop noise, groups multi-step tools and turns, and loads earlier transcript pages', async () => {
  server.workspaces = {
    categories: [
      { key: 'hosted-agent:local:codex', kind: 'hosted-agent', providerId: 'codex', placement: 'local', count: 1 },
    ],
    items: [
      {
        ticketId: 't1',
        ticketTitle: '版本号水印展示',
        directory: '/home/yaolong/.superagent-studio/data/projects/tle/state/work/add-version-watermark',
        worktreeName: 'add-version-watermark',
        state: 'ended',
        stage: 'ended',
        ended: { at: '2026-09-23T00:10:00Z', by: 'executor', outcome: 'merged' },
        updatedAt: '2026-09-23T00:10:00Z',
        executor: { kind: 'hosted-agent', providerId: 'codex', placement: 'local' },
        sessions: [{
          id: 'att-1', kind: 'hosted-attempt', attemptNumber: 1, assignmentId: 'a1', state: 'terminal',
          nativeThreadId: '01a258dd-8566-7991-b249-510debc43a7e', createdAt: '2026-09-23T00:00:00Z',
          exitReason: 'dsh-superagent stopped',
        }],
      },
    ],
  }
  server.transcriptPages = (_id, query) => {
    if (query.cursor === 'before:2') {
      return {
        entries: [
          { id: 't0-s', at: '2026-09-23T00:00:00Z', role: 'system', kind: 'turn-start', text: 'Turn started: t0', turnId: 't0' },
          { id: 't0-m', at: '2026-09-23T00:00:10Z', role: 'assistant', kind: 'message', text: 'Earlier turn inspection result', turnId: 't0' },
        ],
        total: 8,
      }
    }
    return {
      total: 8,
      hasEarlier: true,
      nextCursor: 'before:2',
      entries: [
        { id: 't1-s', at: '2026-09-23T00:01:00Z', role: 'system', kind: 'turn-start', text: 'Turn started: t1', turnId: 't1' },
        { id: 't1-r', at: '2026-09-23T00:01:02Z', role: 'assistant', kind: 'reasoning', text: 'Checking repo layout silently', turnId: 't1' },
        {
          id: 't1-c1', at: '2026-09-23T00:01:05Z', role: 'tool', kind: 'tool', text: 'Command completed (exit 0): git status', turnId: 't1',
          tool: { category: 'command', name: 'Shell', summary: 'git status', detail: 'git status --short', output: 'clean', status: 'done', exitCode: 0 },
        },
        {
          id: 't1-c2', at: '2026-09-23T00:01:06Z', role: 'tool', kind: 'tool', text: 'Command completed (exit 0): ls src', turnId: 't1',
          tool: { category: 'command', name: 'Shell', summary: 'ls src', status: 'done', exitCode: 0 },
        },
        {
          id: 't1-c3', at: '2026-09-23T00:01:07Z', role: 'tool', kind: 'tool', text: 'Calling MCP dsh_worker.orchestrator_read', turnId: 't1',
          tool: { category: 'mcp', name: 'dsh_worker.orchestrator_read', summary: 'dsh_worker.orchestrator_read', status: 'running' },
        },
        { id: 't1-m', at: '2026-09-23T00:01:20Z', role: 'assistant', kind: 'message', text: 'Updated login watermark component.', turnId: 't1' },
      ],
    }
  }

  at({ page: 'workspaces' })
  await mount()

  expect(document.querySelector('.dt-status-title')?.textContent).toBe(zh['tab.workspaces'])
  expect(document.querySelector('.dt-ws-transcript-box .dt-spinner')).toBeNull()
  expect(text()).not.toContain('dsh-superagent stopped')
  expect(text()).toContain(zh['workspaceSessionState.terminal'])
  expect(document.querySelector(`button[aria-label="${zh.workspaceCopyPath}"]`)).not.toBeNull()
  expect(document.querySelector(`button[aria-label="${zh.workspaceCopyThread}"]`)).not.toBeNull()

  // Left session list starts collapsed by default and expands on toggle click.
  expect(all('.dt-ws-session')).toHaveLength(0)
  await click(document.querySelector<HTMLElement>('.dt-ws-sessions-toggle')!)
  expect(all('.dt-ws-session')).toHaveLength(1)

  // Reasoning is collapsed by default; expands on click.
  expect(text()).not.toContain('Checking repo layout silently')
  await click(zh.workspaceThinking)
  expect(text()).toContain('Checking repo layout silently')

  // 3 consecutive tools collapse into a summary toggle; clicking expands them and their details.
  const groupBtn = find(zh.workspaceToolGroup.replace('{count}', '3'), '.dt-ws-tools-toggle')
  expect(text()).not.toContain('dsh_worker.orchestrator_read')
  await click(groupBtn)
  expect(text()).toContain('git status')
  expect(text()).toContain('dsh_worker.orchestrator_read')
  await click(all('.dt-ws-tool-clickable')[0]!)
  expect(text()).toContain('git status --short')
  expect(text()).toContain('clean')

  // Assistant markdown message renders fully without truncation.
  expect(text()).toContain('Updated login watermark component.')

  // Load earlier turn: older turn starts collapsed while latest turn remains expanded.
  await click(zh.workspaceLoadEarlier)
  expect(text()).toContain('Updated login watermark component.')
  expect(text()).not.toContain('Earlier turn inspection result')
  await click(all('.dt-ws-turn-head').find(el => el.textContent?.includes(zh.workspaceTurnTitle.replace('{number}', '1')))!)
  expect(text()).toContain('Earlier turn inspection result')

  // Transcript container is scrollable; scrolling up exposes Jump to latest which resets scrollTop to bottom.
  const box = document.querySelector<HTMLDivElement>('.dt-ws-transcript-box')!
  expect(box).not.toBeNull()
  Object.defineProperty(box, 'scrollHeight', { value: 1000, configurable: true })
  Object.defineProperty(box, 'clientHeight', { value: 400, configurable: true })
  box.scrollTop = 100
  await act(async () => { box.dispatchEvent(new Event('scroll')) })
  const jumpBtn = find(zh.workspaceScrollBottom, '.dt-ws-scroll-bottom')
  await click(jumpBtn)
  expect(box.scrollTop).toBe(1000)
  expect(document.querySelector('.dt-ws-scroll-bottom')).toBeNull()
})
