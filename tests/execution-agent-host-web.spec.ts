import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import { readAgentHostConfig, readAgentHostStartupConfig, writeAgentHostConfig } from '../src/execution/remote/management/config.ts'
import { startAgentHostWeb } from '../src/execution/remote/management/web.ts'

const probes = vi.hoisted(() => ({
  codex: vi.fn(async () => ({ state: 'available', binaryPath: '/usr/bin/codex', binaryVersion: 'codex-cli 1.0',
    defaultModel: 'model-a', models: [{ slug: 'model-a', supportedReasoningLevels: ['low'] }, { slug: 'model-b', supportedReasoningLevels: ['high'] }],
  })),
  claude: vi.fn(async () => ({ state: 'missing' })),
  acp: vi.fn(async ({ id }: { id: string }) => id === 'gemini'
    ? { state: 'available', binaryPath: '/usr/bin/gemini', binaryVersion: 'gemini 2.0' }
    : id === 'qwen' ? { state: 'misconfigured', detail: '<img src=test>检测失败' } : { state: 'missing' }),
}))
vi.mock('../src/execution/providers/acp/discovery.ts', async importOriginal => ({ ...await importOriginal<object>(), discoverAcpRuntime: probes.acp }))
vi.mock('../src/execution/providers/codex/discovery.ts', async importOriginal => ({ ...await importOriginal<object>(), discoverCodexRuntime: probes.codex }))
vi.mock('../src/execution/providers/claude/discovery.ts', async importOriginal => ({ ...await importOriginal<object>(), discoverClaudeRuntime: probes.claude }))

type FormTest = (form: {
  path: string
  document: Document
  Event: typeof Event
  input: (selector: string) => HTMLInputElement
  save: () => Promise<void>
}) => Promise<void>

async function withManagementPage(run: FormTest) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-host-web-'))
  const path = join(directory, 'config.json')
  const server = startAgentHostWeb(path, { host: '127.0.0.1', port: 0 })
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
    await vi.waitFor(() => expect(input('#status').textContent).toBe('已停止'), { timeout: 3000 })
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
    await vi.waitFor(() => expect(input('#probeProviders').disabled).toBe(false))
    expect(geminiProbes()).toBe(checked + 1)
    expect(document.querySelector('details[open][data-provider="gemini"]')).not.toBeNull()
  })
}, 10000)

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
      servers: [{ url: 'ws://first.test/ws/nodes', token: 'first-token' }, { url: 'ws://second.test/ws/nodes', token: 'second-token' }],
      hub: { enabled: true, endpointUrl: 'wss://manager.test', token: 'hub-token' },
    })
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
    await save()
    type('.url', 'ws://FIRST.test:80/ws/nodes')
    type('#hubUrl', 'wss://MANAGER.test:443/ws/execution-hub/node')
    expect(input('.token').value).toBe('old-server')
    expect(input('#hubToken').value).toBe('old-hub')
    type('.url', 'ws://other.test/ws/nodes')
    type('#hubUrl', 'wss://new-manager.test')
    expect(input('.token').value).toBe('')
    expect(input('#hubToken').value).toBe('')
    expect(input('.server:last-child .token').value).toBe('keep-second')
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
