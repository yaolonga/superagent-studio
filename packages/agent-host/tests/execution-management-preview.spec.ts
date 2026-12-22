import { randomUUID } from 'node:crypto'
import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import { collectManagementPreview, managementCommand, type ManagementPreviewRequest } from '@superagent-studio/contracts/management-preview'
import { configApplyParams } from '../src/remote/management/agent-config-protocol.ts'
import { renderPage } from '../src/remote/management/ui/page.ts'

it('分页读取时丢弃未授权字段；拒绝重复游标、超大帧及换线后的响应', async () => {
  const signal = AbortSignal.timeout(3000)
  const cursor = randomUUID()
  const item = { id: 'codex', title: 'Codex', available: true, checkedAt: 'now', authentication: 'unknown', privateData: 'not for display' }
  const reply = { resource: 'providers', items: [item] }
  const read = (request: (params: ManagementPreviewRequest) => Promise<unknown>) => collectManagementPreview('providers', signal, () => true, request)
  const result = await read(async request => request.cursor === cursor ? reply : { ...reply, cursor })
  expect(result).toMatchObject({ providers: [{ id: 'codex' }, { id: 'codex' }] })
  expect(JSON.stringify(result)).not.toContain('privateData')
  await expect(read(async () => ({ ...reply, cursor }))).rejects.toThrow('Invalid preview response')
  await expect(read(async () => ({ ...reply, items: [{ ...item, privateData: 'x'.repeat(50000) }] }))).rejects.toThrow('Invalid preview response')
  let current = true
  await expect(collectManagementPreview('providers', signal, () => current, async () => {
    current = false
    return reply
  })).rejects.toMatchObject({ name: 'PreviewConnectionChanged' })
})

it('复用 AgentHost 导航和工作区，在项目面板内只向同一路径请求三个只读资源，连接变更后失效', async () => {
  const url = new URL('http://localhost/panel/demo/orchestrator/preview?nodeId=one&connection=' + randomUUID())
  const html = renderPage(true)
  for (const forbidden of ['/api/config', '/api/addresses', '/api/self-update', '/api/workspaces/prune', '/api/workspaces/remove', '/ws/auth-terminal', 'id="listenToken"', 'id="hubToken"']) {
    expect(html.includes(forbidden), forbidden).toBe(false)
  }
  const requests: URL[] = []
  let changed = false
  const dom = new JSDOM(html, {
    url: url.href, runScripts: 'dangerously',
    beforeParse(window) {
      window.fetch = async (path, init) => {
        const request = new URL(String(path), url)
        requests.push(request)
        expect(init?.method).toBe('GET')
        expect(init?.headers).toMatchObject({ 'x-orchestrator-request': '1' })
        if (changed) return new Response('', { status: 409 })
        const resource = request.searchParams.get('resource')
        const payload = resource === 'providers' ? { providers: [{ id: 'codex', title: 'Codex', available: true, version: '1.2.3', configurable: true, authSupported: true, modelTestSupported: true, installable: true }] }
          : resource === 'workspaces' ? { ledgerAvailable: true, workspaces: [{ directory: 'repo', exists: true, ownership: 'ledger', state: 'terminal', ticketId: 'ticket-a' }] }
            : { nodeId: 'one', hostname: '<b>one</b>', scope: 'project', platform: 'linux', arch: 'x64', git: {}, lfs: {}, runningCount: 0 }
        return Response.json(payload)
      }
    },
  })
  try {
    const doc = dom.window.document
    const click = (selector: string) => doc.querySelector<HTMLButtonElement>(selector)!.click()
    await vi.waitFor(() => expect(doc.getElementById('status')?.textContent).toBe('在线'))
    expect(doc.getElementById('previewNode')?.textContent).toBe('<b>one</b>')
    expect(doc.querySelector('#previewNode b')).toBeNull()
    click('[data-nav=workspaces]')
    await vi.waitFor(() => expect(doc.querySelector('.workspace-card')?.textContent).toContain('ticket-a'))
    click('.workspace-card summary')
    expect(doc.querySelector('.workspace-card[open] .workspace-path')?.textContent).toBe('repo')
    expect(doc.querySelector('.workspace-card .danger')).toBeNull()
    click('[data-nav=providers]')
    await vi.waitFor(() => expect(doc.querySelector('.provider')?.textContent).toContain('Codex'))
    expect(doc.querySelector('.provider button')).toBeNull()
    expect(doc.getElementById('providerHint')?.textContent).toContain('只读')
    expect(requests.map(request => request.searchParams.get('resource'))).toEqual(['status', 'workspaces', 'providers'])
    for (const request of requests) {
      expect(request.pathname).toBe(url.pathname)
      expect(request.searchParams.get('connection')).toBe(url.searchParams.get('connection'))
    }
    changed = true
    click('#topbarRefresh')
    await vi.waitFor(() => expect(doc.getElementById('status')?.textContent).toBe('连接已失效'))
    expect(doc.querySelector('[data-panel]:not([hidden])')).toBeNull()
  } finally { dom.window.close() }
})

it('按当前连接授权复用智能体配置、模型测试和登录终端；失效后不再投递输入', async () => {
  const url = new URL('https://studio.example.test/panel/demo/orchestrator/preview?nodeId=one&connection=' + randomUUID())
  const sessionId = randomUUID()
  const calls: { action: string; providerId?: string; body?: Record<string, unknown> }[] = []
  const urls = new Set<string>()
  let type: ((chunk: string) => void) | undefined
  const write = vi.fn()
  const dispose = vi.fn()
  const revision = randomUUID() + ':2'
  const provider = { id: 'codex', title: 'Codex', available: true, configurable: true, authSupported: true,
    modelTestSupported: true, installable: true, managedInstalled: true, providerConfig: { supported: true } }
  const form = { schema: { fields: [{ key: 'model', label: '模型', kind: 'model' }] },
    snapshot: { schemaVersion: 1, revision, values: {} }, effective: {}, authentication: 'unknown' }
  let secure = false, polled = false, changed = false
  const dom = new JSDOM(renderPage(true), {
    url: url.href + '#providers', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      Object.assign(window, { isSecureContext: true })
      window.fetch = async (path, init) => {
        const request = new URL(String(path), url)
        if (changed) return new Response('', { status: 409 })
        if (init?.method === 'POST') {
          urls.add(request.href)
          const call = managementCommand.parse(JSON.parse(String(init.body)))
          calls.push(call)
          switch (call.action) {
            case 'config.get': return Response.json({ ok: true, result: form })
            case 'config.apply': return Response.json({ ok: true, result: { status: 'applied' } })
            case 'modelTest.run': return Response.json({ ok: true, result: { status: 'passed', output: 'MODEL_OK' } })
            case 'modelProvider.get': return Response.json({ supportedApis: ['openai-responses'], mode: 'provider', baseURL: 'https://provider.example.test', model: 'sample' })
            case 'modelProvider.save': return Response.json({ ok: true, config: { hasApiKey: true, apiKeyPreview: '***' } })
            case 'auth.open': return Response.json({ sessionId, instructions: '测试登录' })
            case 'auth.poll':
              if (polled) return new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(Error('closed'))))
              polled = true
              return Response.json({ events: [{ type: 'output', data: 'login' }] })
            default: return Response.json({ ok: true })
          }
        }
        return Response.json(request.searchParams.get('resource') === 'providers' ? { providers: [provider] } : {
          nodeId: 'one', git: {}, lfs: {}, access: 'agents', defaults: true, modelTest: true, secure,
        })
      }
    },
  })
  try {
    const { document, Event } = dom.window
    for (const dialog of document.querySelectorAll('dialog')) {
      dialog.showModal ??= () => { dialog.open = true }
      dialog.close ??= () => { dialog.open = false; dialog.dispatchEvent(new Event('close')) }
    }
    const input = (selector: string) => document.querySelector<HTMLInputElement>(selector)!
    const action = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('.provider button')).find(b => b.textContent === label)
    await vi.waitFor(() => expect(action('配置执行默认值')).toBeDefined())
    expect(action('卸载')).toBeUndefined()
    expect(action('模型 Provider')).toBeUndefined()
    expect(action('CLI 登录')).toBeUndefined()
    expect(input('#providerHint').textContent).toContain('安全连接')
    action('配置执行默认值')!.click()
    const model = '[data-config-field="model"]'
    await vi.waitFor(() => expect(input(model)).not.toBeNull())
    input(model).value = 'sample'
    input(model).dispatchEvent(new Event('input'))
    input('#saveAgentConfig').click()
    await vi.waitFor(() => expect(input('#agentConfigFeedback').textContent).toContain('已保存'))
    const apply = calls.find(c => c.action === 'config.apply')!
    expect(configApplyParams.parse({ providerId: apply.providerId, ...apply.body })).toMatchObject({ providerId: 'codex', baseRevision: revision, patch: { set: { model: 'sample' } } })
    input('#closeAgentConfig').click()
    action('模型测试')!.click()
    input('#mtRun').click()
    await vi.waitFor(() => expect(input('#mtResult').textContent).toBe('MODEL_OK'))
    input('#closeMtDialog').click()
    secure = true
    input('#topbarRefresh').click()
    await vi.waitFor(() => expect(action('模型 Provider')).toBeDefined())
    action('模型 Provider')!.click()
    await vi.waitFor(() => expect(input('#pmSave').disabled).toBe(false))
    input('#pmApiKey').value = 'sample-key'
    input('#pmSave').click()
    await vi.waitFor(() => expect(input('#pmApiKey').value).toBe(''))
    expect(calls.find(c => c.action === 'modelProvider.save')).toMatchObject({ providerId: 'codex', body: { apiKey: 'sample-key' } })
    input('#closePmDialog').click()
    action('CLI 登录')!.click()
    Object.assign(dom.window, {
      Terminal: class {
        cols = 80; rows = 25; write = write; dispose = dispose
        loadAddon() {}; open() {}; focus() {}; writeln() {}
        onData(send: (chunk: string) => void) { type = send; return { dispose() {} } }
      },
      FitAddon: { FitAddon: class { fit() {} } },
    })
    for (const asset of ['xterm.css', 'xterm.js', 'xterm-addon-fit.js']) {
      const expected = new URL(url)
      expected.searchParams.set('asset', asset)
      const resources = () => [...document.head.querySelectorAll('link[href],script[src]')]
      const address = (node: Element) => node.getAttribute('href') ?? node.getAttribute('src')
      await vi.waitFor(() => expect(resources().map(address)).toContain(expected.href))
      resources().find(node => address(node) === expected.href)!.dispatchEvent(new Event('load'))
    }
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('login'))
    type!('abc')
    await vi.waitFor(() => expect(calls).toContainEqual({ action: 'auth.input', providerId: 'codex', body: { sessionId, data: 'abc' } }))
    input('#closeAuthDialog').click()
    await vi.waitFor(() => expect(calls).toContainEqual({ action: 'auth.close', providerId: 'codex', body: { sessionId } }))
    expect(dispose).toHaveBeenCalledOnce()
    polled = false
    action('CLI 登录')!.click()
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2))
    expect(urls).toEqual(new Set([url.href]))
    changed = true
    input('#topbarRefresh').click()
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(2))
    type!('late')
    expect(calls.filter(c => c.action === 'auth.input')).toHaveLength(1)
    expect(document.querySelector('dialog[open]')).toBeNull()
  } finally { dom.window.close() }
})

it('完整管理只允许逐个确认清理已结束的干净工作区，且只向当前节点提交工作区 ID', async () => {
  const entry = { id: 'a1234567890123456789', directory: 'repo', exists: true, ownership: 'ledger',
    controllerId: 'controller', profileId: 'test', ticketId: 'task', state: 'terminal', ownedWork: 'confirmed-stopped', git: { kind: 'clean' } }
  const workspaces = [entry, { ...entry, git: { kind: 'dirty' } }, { ...entry, state: 'running' }, { ...entry, ownedWork: 'unknown' },
    { ...entry, ownedWork: undefined }]
  const calls: unknown[] = []
  const confirm = vi.fn(() => false)
  const dom = new JSDOM(renderPage(true), {
    url: 'https://studio.example.test/preview?nodeId=one&connection=' + randomUUID() + '#workspaces', runScripts: 'dangerously',
    beforeParse(window) {
      window.confirm = confirm
      window.fetch = async (path, init) => {
        if (init?.method === 'POST') {
          calls.push(managementCommand.parse(JSON.parse(String(init.body))))
          return Response.json({ ok: true, removed: true })
        }
        return Response.json(new URL(String(path)).searchParams.get('resource') === 'workspaces'
          ? { ledgerAvailable: true, workspaces: calls.length ? [] : workspaces }
          : { nodeId: 'one', git: {}, lfs: {}, access: 'full' })
      }
    },
  })
  try {
    const doc = dom.window.document
    await vi.waitFor(() => expect(doc.querySelectorAll('.workspace-card .danger')).toHaveLength(1))
    expect(doc.querySelector('#pruneWorkspaces')).toBeNull()
    const remove = doc.querySelector<HTMLButtonElement>('.workspace-card .danger')!
    remove.click()
    expect(calls).toHaveLength(0)
    confirm.mockReturnValue(true)
    remove.click()
    await vi.waitFor(() => expect(doc.querySelector('.workspace-card')).toBeNull())
    expect(calls).toEqual([{ action: 'workspace.remove', body: { id: entry.id } }])
  } finally { dom.window.close() }
})
