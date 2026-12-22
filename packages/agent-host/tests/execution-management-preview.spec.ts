import { randomUUID } from 'node:crypto'
import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import { collectManagementPreview, type ManagementPreviewRequest } from '@superagent-studio/contracts/management-preview'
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
  for (const forbidden of ['/api/config', '/api/addresses', '/api/self-update', '/api/workspaces/prune', '/ws/auth-terminal', '<dialog']) {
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
        const payload = resource === 'providers' ? { providers: [{ id: 'codex', title: 'Codex', available: true, version: '1.2.3' }] }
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
