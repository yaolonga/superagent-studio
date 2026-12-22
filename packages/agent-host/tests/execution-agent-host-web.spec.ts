import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import { readAgentHostConfig, readAgentHostStartupConfig, writeAgentHostConfig } from '../src/remote/management/config.ts'
import { startAgentHostWeb } from '../src/remote/management/web.ts'

const probes = vi.hoisted(() => ({
  codex: vi.fn(async () => ({ state: 'available', binaryPath: '/usr/bin/codex', binaryVersion: 'codex-cli 1.0',
    defaultModel: 'model-a', models: [{ slug: 'model-a', supportedReasoningLevels: ['low'] }, { slug: 'model-b', supportedReasoningLevels: ['high'] }],
  })),
  claude: vi.fn(async () => ({ state: 'missing' })),
  acp: vi.fn(async ({ id }: { id: string }) => id === 'gemini'
    ? { state: 'available', binaryPath: '/usr/bin/gemini', binaryVersion: 'gemini 2.0' }
    : id === 'qwen' ? { state: 'misconfigured', detail: '<img src=test>检测失败' } : { state: 'missing' }),
}))
vi.mock('../src/providers/acp/discovery.ts', async importOriginal => ({ ...await importOriginal<object>(), discoverAcpRuntime: probes.acp }))
vi.mock('../src/providers/codex/discovery.ts', async importOriginal => ({ ...await importOriginal<object>(), discoverCodexRuntime: probes.codex }))
vi.mock('../src/providers/claude/discovery.ts', async importOriginal => ({ ...await importOriginal<object>(), discoverClaudeRuntime: probes.claude }))

type FormTest = (form: {
  path: string
  document: Document
  Event: typeof Event
  input: (selector: string) => HTMLInputElement
  save: () => Promise<void>
}) => Promise<void>

async function withManagementPage(run: FormTest, options?: {
  lifecycle?: Parameters<typeof startAgentHostWeb>[2] | ((configPath: string) => Parameters<typeof startAgentHostWeb>[2])
  seedConfig?: Parameters<typeof writeAgentHostConfig>[0]
  initialStatus?: string
}) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-host-web-'))
  const path = join(directory, 'config.json')
  if (options?.seedConfig) writeAgentHostConfig(options.seedConfig, path)
  const lifecycle = typeof options?.lifecycle === 'function' ? options.lifecycle(path) : options?.lifecycle
  const server = startAgentHostWeb(path, { host: '127.0.0.1', port: 0 }, lifecycle)
  let dom: JSDOM | undefined
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test endpoint')
    const url = `http://127.0.0.1:${address.port}`
    dom = new JSDOM(await (await fetch(url)).text(), {
      url, runScripts: 'dangerously',
      beforeParse(window) {
        window.fetch = (path, init) => fetch(new URL(String(path), url), init)
      },
    })
    const { document, Event } = dom.window
    const input = (selector: string) => document.querySelector<HTMLInputElement>(selector)!
    const save = async () => {
      input('#save').click()
      await vi.waitFor(() => expect(input('#save').disabled).toBe(false))
      expect(input('#saveMessage').textContent).toContain('配置已保存')
    }
    await vi.waitFor(() => expect(input('#status').textContent).toBe(options?.initialStatus ?? '已停止'), { timeout: 3000 })
    // Provider inventory also includes a short, asynchronous Git preflight.
    // Finish the initial request before a test can tear down this document.
    await vi.waitFor(() => expect(input('#providerCount').textContent).toMatch(/^已检测到 \d+ \/ \d+$/), { timeout: 5000 })
    await run({ path, document, Event, input, save })
  } finally {
    dom?.window.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
}

it('独立管理页区分本机 CLI 检测和实际能力，手动刷新保留展开状态', async () => {
  await withManagementPage(async ({ document, input }) => {
    await vi.waitFor(() => expect(input('#providerCount').textContent).toMatch(/^已检测到 2 \/ \d+$/))
    expect(input('#providers [data-provider="codex"]').textContent).toContain('process-tree')
    const gemini = input('#providers [data-provider="gemini"]')
    expect(gemini.textContent).toContain('/usr/bin/gemini')
    expect(gemini.textContent).toContain('待 ACP 握手确认')
    expect(gemini.querySelector('img')?.src).toMatch(/^data:image\/svg\+xml,/)
    expect(input('#unavailableItems').textContent).toContain('CLI 检测失败')
    expect(input('#unavailableItems').textContent).not.toContain('<img src=test>')
    expect(document.querySelector('img[src="test"]')).toBeNull()
    gemini.querySelector('summary')!.click()
    const geminiProbes = () => probes.acp.mock.calls.filter(([provider]) => provider.id === 'gemini').length
    const checked = geminiProbes()
    input('#probeProviders').click()
    await vi.waitFor(() => expect(input('#probeProviders').disabled).toBe(false), { timeout: 12000 })
    expect(geminiProbes()).toBe(checked + 1)
    expect(document.querySelector('details[open][data-provider="gemini"]')).not.toBeNull()
  })
}, 20000)

it('管理页的 Git 预检只返回能力与策略摘要，不暴露 origin 白名单', async () => {
  await withManagementPage(async ({ path, document }) => {
    writeAgentHostConfig({ ...readAgentHostConfig(path), gitPolicy: {
      mode: 'unavailable', allowedOrigins: ['https://private.example/team/repository.git'],
      allowedRefPrefix: 'refs/heads/ticket/', lfs: 'required',
    } }, path)
    const result = await (await fetch(new URL('/api/providers', document.URL))).json()
    expect(result.gitStatus).toMatchObject({
      git: { available: true }, mode: 'unavailable', lfsPolicy: 'required', allowedOriginsCount: 1,
    })
    expect(JSON.stringify(result.gitStatus)).not.toContain('private.example')
    expect(JSON.stringify(result.gitStatus)).not.toContain('repository')
  })
}, 10000)

it('第三方页面不能修改 AgentHost 的管理权限或读取本机节点配置', async () => {
  await withManagementPage(async ({ document }) => {
    const url = new URL('/api/config', document.URL)
    const response = await fetch(url, { method: 'PUT', headers: { origin: 'https://other.invalid', 'content-type': 'application/json' }, body: '{}' })
    expect(response.status).toBe(403)
    const read = await fetch(new URL('/api/providers/codex/config', document.URL), { headers: { origin: 'https://other.invalid' } })
    expect(read.status).toBe(403)
  })
}, 10000)

it('Codex 配置弹窗随模型筛选思考程度，保存后可以删除节点覆盖', async () => {
  await withManagementPage(async ({ document, Event, input }) => {
    const selector = '[data-provider="codex"] .actions button'
    await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull())
    const dialog = document.querySelector<HTMLDialogElement>('#agentConfigDialog')!
    dialog.showModal ??= () => { dialog.open = true }
    dialog.close ??= () => { dialog.open = false; dialog.dispatchEvent(new Event('close')) }
    input(selector).click()
    const model = '[data-config-field="model"]'
    const effort = () => document.querySelector<HTMLSelectElement>('[data-config-field="reasoningEffort"]')!
    const sandbox = '[data-config-field="sandbox"]'
    const change = (field: string, value: string) => { input(field).value = value; input(field).dispatchEvent(new Event('input')) }
    await vi.waitFor(() => expect([...effort().options].map(option => option.value)).toEqual(['', 'low']))
    change(model, 'model-b')
    expect([...effort().options].map(option => option.value)).toEqual(['', 'high'])
    change('[data-config-field="reasoningEffort"]', 'high')
    change(sandbox, 'read-only')
    input('#saveAgentConfig').click()
    await vi.waitFor(() => expect(input('#agentConfigFeedback').textContent).toContain('已保存'))
    expect(input(sandbox).value).toBe('read-only')
    expect(effort().value).toBe('high')
    change(sandbox, '')
    input('#saveAgentConfig').click()
    await vi.waitFor(() => expect(input('#agentConfigFeedback').textContent).toContain('已保存'))
    expect(input(sandbox).value).toBe('')
    expect(input(sandbox).textContent).toContain('沿用默认 · 工作区可写')
  })
}, 10000)

it('管理页可同时开启三条路径，保存及移除多条连接，停用后保留表单', async () => {
  await withManagementPage(async ({ path, document, Event, input, save }) => {
    expect(document.querySelectorAll('#listenEnabled, #serversEnabled, #hubEnabled')).toHaveLength(3)
    for (const selector of ['#listenEnabled', '#serversEnabled', '#hubEnabled']) input(selector).click()
    for (const selector of ['#listenFields', '#serverFields', '#hubFields']) expect(input(selector).hidden).toBe(false)
    input('#listenHost').value = '0.0.0.0'
    input('#listenHost').dispatchEvent(new Event('input'))
    expect(input('#listenExample').textContent).not.toContain('0.0.0.0')
    input('#listenHost').value = '10.20.30.40'
    input('#listenHost').dispatchEvent(new Event('input'))
    expect(input('#listenExample').textContent).toContain('ws://10.20.30.40:19840/ws/nodes')
    input('#listenToken').value = 'listen-token'
    input('#addServer').click()
    input('.server:first-child .name').value = ' 货车项目 '
    input('.server:first-child .url').value = 'ws://first.test/ws/nodes'
    input('.server:first-child .token').value = 'first-token'
    input('.server:last-child .url').value = 'ws://second.test/ws/nodes'
    input('.server:last-child .token').value = 'second-token'
    input('#hubUrl').value = 'wss://manager.test'
    input('#hubToken').value = 'hub-token'
    await save()
    const saved = readAgentHostStartupConfig(path)
    expect(saved).toMatchObject({
      listen: { enabled: true, host: '10.20.30.40', port: 19840, token: 'listen-token' },
      servers: [{ name: '货车项目', url: 'ws://first.test/ws/nodes', token: 'first-token' }, { url: 'ws://second.test/ws/nodes', token: 'second-token' }],
      hub: { enabled: true, endpointUrl: 'wss://manager.test', token: 'hub-token' },
    })
    expect(input('.server:first-child .name').value).toBe('货车项目')
    expect(input('#overviewConnections').textContent).toContain('货车项目')
    input('.server:first-child button').click()
    input('#listenEnabled').click()
    input('#hubEnabled').click()
    await save()
    expect(input('#listenFields').hidden).toBe(true)
    expect(readAgentHostStartupConfig(path)).toMatchObject({ listen: undefined, hub: undefined, servers: [saved.servers[1]] })
    expect(readAgentHostConfig(path)).toMatchObject({ listen: { enabled: false, token: 'listen-token' }, hub: { enabled: false, token: 'hub-token' } })
  })
}, 10000)

it('直连和 Hub 更换目的地后不复用旧 Token，等价地址和其他连接保持不变', async () => {
  await withManagementPage(async ({ path, Event, input, save }) => {
    const type = (selector: string, value: string) => {
      input(selector).value = value
      input(selector).dispatchEvent(new Event('input'))
    }
    input('#serversEnabled').click()
    input('#hubEnabled').click()
    type('.token', 'old-server')
    type('.url', 'ws://first.test')
    type('.url', 'ws://first.test/ws/nodes')
    input('#addServer').click()
    type('.server:last-child .url', 'wss://second.test/ws/nodes')
    type('.server:last-child .token', 'keep-second')
    type('#hubUrl', 'wss://manager.test')
    type('#hubToken', 'old-hub')
    type('.management-access', 'agents')
    type('.server:last-child .management-access', 'none')
    type('#hubManagementAccess', 'full')
    type('#projectManagementAccess', 'agents')
    await save()
    expect(readAgentHostStartupConfig(path)).toMatchObject({
      servers: [{ managementAccess: 'agents' }, { managementAccess: 'none' }],
      hub: { managementAccess: 'full', projectManagementAccess: 'agents' },
    })
    type('.url', 'ws://FIRST.test:80/ws/nodes')
    type('#hubUrl', 'wss://MANAGER.test:443/ws/execution-hub/node')
    expect(input('.token').value).toBe('old-server')
    expect(input('#hubToken').value).toBe('old-hub')
    expect(input('#hubManagementAccess').value).toBe('full')
    expect(input('.management-access').value).toBe('agents')
    type('.url', 'ws://other.test/ws/nodes')
    type('#hubUrl', 'wss://new-manager.test')
    expect(input('.token').value).toBe('')
    expect(input('#hubToken').value).toBe('')
    expect(input('.server:last-child .token').value).toBe('keep-second')
    expect(input('#hubManagementAccess').value).toBe('read')
    expect(input('#projectManagementAccess').value).toBe('read')
    expect(input('.management-access').value).toBe('read')
    expect(input('.server:last-child .management-access').value).toBe('none')
    type('#hubToken', 'new-hub')
    await save()
    expect(readAgentHostStartupConfig(path)).toMatchObject({
      servers: [{ url: 'ws://other.test/ws/nodes', token: '' }, { url: 'wss://second.test/ws/nodes', token: 'keep-second' }],
      hub: { endpointUrl: 'wss://new-manager.test', token: 'new-hub' },
    })
    // Simulate form autofill without an input event and check the final submission guard.
    input('.server:last-child .url').value = 'wss://changed.test/ws/nodes'
    await save()
    expect(readAgentHostStartupConfig(path).servers[1]).toMatchObject({ url: 'wss://changed.test/ws/nodes', token: '' })
  })
}, 10000)

it('管理页实时展示各条连接的在线状态与重连错误，未生效修改标示待保存重启', async () => {
  await withManagementPage(async ({ document, Event, input }) => {
    await vi.waitFor(() => expect(input('#serversStatus').textContent).toBe('已连接 1/2'))
    expect(input('#listenStatus').textContent).toBe('已接入 SuperAgent')
    expect(input('#hubStatus').textContent).toBe('重连中')
    expect(input('#hubStatusDetail').textContent).toContain('ECONNREFUSED')
    const rows = document.querySelectorAll('#servers .server')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.querySelector('.server-status-badge')?.textContent).toBe('已连接')
    expect(rows[1]!.querySelector('.server-status-badge')?.textContent).toBe('重连中')
    expect(rows[1]!.querySelector('.server-status-detail')?.textContent).toContain('connect ETIMEDOUT')
    expect(input('#overviewConnections').textContent).toContain('已接入 SuperAgent')
    expect(input('#overviewConnections').textContent).toContain('已连接 1/2')
    expect(input('#overviewConnections').textContent).toContain('重连中')

    // Editing a server URL in the form immediately marks that row as pending apply.
    input('#addServer').click()
    const newUrl = document.querySelector<HTMLInputElement>('#servers .server:last-child .url')!
    newUrl.value = 'ws://new-env.test/ws/nodes'
    newUrl.dispatchEvent(new Event('input'))
    expect(document.querySelector('#servers .server:last-child .server-status-badge')?.textContent).toBe('待保存生效')
  }, {
    seedConfig: {
      listen: { enabled: true, host: '127.0.0.1', port: 19840, token: 'listen-token' },
      serversEnabled: true,
      servers: [
        { name: '测试环境', url: 'ws://first.test:80/ws/nodes', token: 'token-1' },
        { name: '生产环境', url: 'ws://second.test/ws/nodes', token: 'token-2' },
      ],
      hub: { enabled: true, endpointUrl: 'wss://manager.test', token: 'hub-token' },
    },
    lifecycle: {
      start: async () => {},
      restart: async () => {},
      stop: async () => {},
      afterStop: () => {},
      executionError: () => undefined,
      connectionsStatus: () => ({
        listen: { state: 'connected', host: '127.0.0.1', port: 19840, connectedAt: '2026-12-18T08:00:00.000Z' },
        servers: [
          { name: '测试环境', url: 'ws://first.test/ws/nodes', state: 'connected', connectedAt: '2026-12-18T08:00:01.000Z' },
          { name: '生产环境', url: 'ws://second.test/ws/nodes', state: 'reconnecting', error: 'connect ETIMEDOUT' },
        ],
        hub: { url: 'wss://manager.test/ws/execution-hub/node', state: 'reconnecting', error: 'ECONNREFUSED' },
      }),
    },
  })
}, 10000)

it('支持单条客户端断开/连接/重连、通道独立启停，以及单独停止执行器', async () => {
  let activeListen = true
  let activeServers = new Set(['ws://first.test/ws/nodes', 'ws://second.test/ws/nodes'])
  const reconnected: string[] = []
  let executionStopped = false
  let processStopped = false
  await withManagementPage(async ({ path, document, input }) => {
    await vi.waitFor(() => expect(input('#serversStatus').textContent).toBe('已连接 2/2'))
    // Disconnect only the second client; first client and listen remain connected.
    const secondRow = () => document.querySelectorAll('#servers .server')[1]!
    secondRow().querySelector<HTMLButtonElement>('.server-disconnect')!.click()
    await vi.waitFor(() => expect(input('#serversStatus').textContent).toBe('已连接'))
    expect(readAgentHostConfig(path).servers[1]).toMatchObject({ url: 'ws://second.test/ws/nodes', token: 'token-2', enabled: false })
    expect(readAgentHostStartupConfig(path).servers).toHaveLength(1)
    expect(secondRow().querySelector('.server-status-badge')?.textContent).toBe('已停用')

    // Reconnect the first client directly.
    const firstRow = () => document.querySelectorAll('#servers .server')[0]!
    firstRow().querySelector<HTMLButtonElement>('.server-reconnect')!.click()
    await vi.waitFor(() => {
      expect(reconnected).toEqual(['ws://first.test/ws/nodes'])
      expect(secondRow().querySelector<HTMLButtonElement>('.server-connect')!.disabled).toBe(false)
    })

    // Re-connect the second client without touching listen or first client.
    secondRow().querySelector<HTMLButtonElement>('.server-connect')!.click()
    await vi.waitFor(() => expect(input('#serversStatus').textContent).toBe('已连接 2/2'))
    await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>('[data-channel-btn="listen"]')!.disabled).toBe(false))
    expect(readAgentHostStartupConfig(path).servers).toHaveLength(2)

    // Stop only the listen channel via its independent channel button.
    const listenBtn = document.querySelector<HTMLButtonElement>('[data-channel-btn="listen"]')!
    expect(listenBtn.textContent).toBe('停止监听')
    listenBtn.click()
    await vi.waitFor(() => expect(listenBtn.textContent).toBe('启动监听'))
    expect(activeListen).toBe(false)
    expect(activeServers.size).toBe(2)

    // Stop only execution via /api/stop-execution (management page stays alive).
    const stopExecRes = await fetch(new URL('/api/stop-execution', document.URL), { method: 'POST' })
    expect(stopExecRes.status).toBe(200)
    expect(executionStopped).toBe(true)
    expect(processStopped).toBe(false)
  }, {
    seedConfig: {
      listen: { enabled: true, host: '127.0.0.1', port: 19840, token: 'listen-token' },
      serversEnabled: true,
      servers: [
        { name: '环境A', url: 'ws://first.test/ws/nodes', token: 'token-1' },
        { name: '环境B', url: 'ws://second.test/ws/nodes', token: 'token-2' },
      ],
    },
    lifecycle: configPath => ({
      start: async () => { executionStopped = false },
      restart: async () => {},
      stopExecution: async () => { executionStopped = true },
      stop: async () => { processStopped = true },
      afterStop: () => {},
      executionError: () => undefined,
      applyConnections: async () => {
        const cfg = readAgentHostConfig(configPath)
        activeListen = !!cfg.listen && cfg.listen.enabled !== false
        activeServers = new Set(
          cfg.serversEnabled === false ? [] : cfg.servers.filter(s => s.enabled !== false).map(s => s.url),
        )
        return { applied: true, requiresRestart: false, message: '连接配置已热生效（仅更新变更通道）' }
      },
      reconnectServer: async url => {
        reconnected.push(url)
        return activeServers.has(url)
      },
      connectionsStatus: () => executionStopped ? undefined : ({
        ...(activeListen ? { listen: { state: 'listening' as const, host: '127.0.0.1', port: 19840 } } : {}),
        servers: [...activeServers].map(url => ({ url, state: 'connected' as const })),
      }),
    }),
  })
}, 10000)
