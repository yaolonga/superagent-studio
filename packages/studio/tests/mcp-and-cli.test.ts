import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseStudioCliArguments } from '../src/server/cli-args.js'
import { handleMcpHttpRequest, handleMcpMessage } from '../src/server/mcp/protocol.js'
import { buildStudioMcpTools, type McpToolBackend } from '../src/server/mcp/tools.js'
import { createAccessTokenStore } from '../src/server/services/access-token.js'
import { createIntegrationTokenStore, scopeAllows } from '../src/server/services/integration-tokens.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'studio-mcp-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function createStubBackend(overrides: Partial<McpToolBackend> = {}): McpToolBackend {
  return {
    getStatus: vi.fn(async () => ({ version: '0.4.0', projectsOnline: 1, projectsTotal: 1 })),
    listProjects: vi.fn(async () => ({ projects: [{ projectId: 'demo', serviceState: 'running' }] })),
    getProject: vi.fn(async (projectId) => ({ projectId, serviceState: 'running' })),
    getProjectTickets: vi.fn(async (projectId, state, limit) => ({ projectId, state, limit, items: [] })),
    getProjectThreads: vi.fn(async (projectId, filter, limit) => ({ projectId, filter, limit, items: [] })),
    getProjectLogs: vi.fn(async () => ({ file: 'demo.log', tail: 'token=sk-1234567890abcdef1234567890 ok' })),
    listDispatches: vi.fn(async () => ({ dispatches: [] })),
    listExecutors: vi.fn(async () => ({ clients: [], nodes: [] })),
    getStorage: vi.fn(async () => ({ scannedAt: null, hosts: [] })),
    runDoctor: vi.fn(async () => ({ checks: [] })),
    listApprovals: vi.fn(async () => ({ approvals: [] })),
    listOperations: vi.fn(async () => ({ operations: [{ op: 'project_model_set', label: '修改模型' }] })),
    dispatchTask: vi.fn(async (input) => ({ ok: true, message: `dispatched to ${input.projectId}`, input })),
    proposeOperation: vi.fn(async (input) => ({ ok: true, approvalId: 'apr_1', status: 'pending', input })),
    projectLifecycle: vi.fn(async (projectId, action) => ({ ok: true, projectId, action })),
    ticketAction: vi.fn(async (projectId, ticketId, action) => ({ ok: true, projectId, ticketId, action })),
    scanStorage: vi.fn(async () => ({ scannedAt: '2026-12-26T00:00:00Z', hosts: [] })),
    ...overrides,
  }
}

function makeMockRes() {
  let statusCode = 0
  let headers: Record<string, string> = {}
  let body = ''
  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code
      headers = hdrs ?? {}
      return res
    },
    end(chunk?: string) {
      if (chunk) body += chunk
      return res
    },
  } as unknown as ServerResponse
  return { res, get: () => ({ statusCode, headers, body }) }
}

describe('parseStudioCliArguments (CLI & MCP)', () => {
  it('parses new integration and MCP commands cleanly', () => {
    expect(parseStudioCliArguments(['status', '--json'])).toMatchObject({ command: 'status', json: true })
    expect(parseStudioCliArguments(['doctor', '--project', 'demo', '--json'])).toMatchObject({
      command: 'doctor',
      projectId: 'demo',
      json: true,
    })
    expect(parseStudioCliArguments(['project', 'restart', 'demo', '--json'])).toMatchObject({
      command: 'project',
      projectAction: 'restart',
      projectName: 'demo',
      json: true,
    })
    expect(parseStudioCliArguments(['project', 'tickets', 'demo', '--state', 'working', '--limit', '10'])).toMatchObject({
      command: 'project',
      projectAction: 'tickets',
      projectName: 'demo',
      state: 'working',
      limit: '10',
    })
    expect(parseStudioCliArguments(['dispatch', 'send', '--project', 'demo', '--title', 'Fix bug', '--text', 'Details'])).toMatchObject({
      command: 'dispatch',
      subAction: 'send',
      projectId: 'demo',
      title: 'Fix bug',
      text: 'Details',
    })
    expect(parseStudioCliArguments(['dispatch', 'status', 'disp-123456', '--json'])).toMatchObject({
      command: 'dispatch',
      subAction: 'status',
      targetId: 'disp-123456',
      json: true,
    })
    expect(parseStudioCliArguments(['storage', 'scan', '--json'])).toMatchObject({
      command: 'storage',
      subAction: 'scan',
      json: true,
    })
    expect(parseStudioCliArguments(['token', 'create', '--label', 'cursor', '--scope', 'dispatch'])).toMatchObject({
      command: 'token',
      subAction: 'create',
      label: 'cursor',
      mcpScope: 'dispatch',
    })
    expect(parseStudioCliArguments(['mcp', '--allow-write', '--url', 'http://127.0.0.1:3091', '--token', 'ssm_abc'])).toMatchObject({
      command: 'mcp',
      allowWrite: true,
      url: 'http://127.0.0.1:3091',
      token: 'ssm_abc',
    })
    expect(parseStudioCliArguments(['shutdown', '--scope', 'all'])).toMatchObject({
      command: 'shutdown',
      scope: 'all',
    })
  })

  it('rejects invalid scopes for command context', () => {
    expect(() => parseStudioCliArguments(['token', 'create', '--label', 'x', '--scope', 'all'])).toThrow(/read、dispatch 或 ops/)
    expect(() => parseStudioCliArguments(['shutdown', '--scope', 'read'])).toThrow(/studio 或 all/)
    expect(() => parseStudioCliArguments(['status', '--scope', 'read'])).toThrow(/只用于/)
  })
})

describe('integration token store & Bearer auth', () => {
  it('stores only hashed secrets and enforces create/verify/revoke lifecycle', () => {
    const filePath = join(makeTempDir(), 'mcp-tokens.json')
    const store = createIntegrationTokenStore({ filePath, useRuntimeStorage: false })

    const created = store.create({ label: 'Cursor Desktop', scope: 'dispatch' })
    expect(created.token.startsWith('ssm_')).toBe(true)
    expect(store.countActive()).toBe(1)

    const disk = readFileSync(filePath, 'utf8')
    expect(disk).not.toContain(created.token)
    expect(disk).toContain(created.record.prefix)

    expect(store.verify(created.token)).toMatchObject({
      id: created.record.id,
      scope: 'dispatch',
      active: true,
    })
    expect(store.verify('ssm_invalid_secret_value')).toBeNull()

    const revoked = store.revoke(created.record.id)
    expect(revoked?.active).toBe(false)
    expect(store.countActive()).toBe(0)
    expect(store.verify(created.token)).toBeNull()
    expect(scopeAllows('ops', 'dispatch')).toBe(true)
    expect(scopeAllows('dispatch', 'read')).toBe(true)
    expect(scopeAllows('read', 'dispatch')).toBe(false)
  })

  it('allows Bearer token only when explicitly opted in on AccessTokenStore', () => {
    const dir = makeTempDir()
    const store = createAccessTokenStore({
      initialToken: 'studio-secret-token',
      tokenFile: join(dir, 'token'),
      hostFallbackFile: join(dir, 'token'),
      envOverride: false,
      useRuntimeStorage: false,
      initialPersisted: true,
    })

    const bearerReq = { headers: { authorization: 'Bearer studio-secret-token' } } as IncomingMessage
    const wrongBearerReq = { headers: { authorization: 'Bearer wrong-token' } } as IncomingMessage
    const cookieReq = { headers: { cookie: 'pm-token=studio-secret-token' } } as IncomingMessage

    expect(store.isAuthenticated(cookieReq)).toBe(true)
    expect(store.isAuthenticated(bearerReq)).toBe(false)
    expect(store.isAuthenticated(bearerReq, { allowBearer: true })).toBe(true)
    expect(store.isAuthenticated(wrongBearerReq, { allowBearer: true })).toBe(false)
  })
})

describe('MCP protocol & scoped tools', () => {
  const meta = { name: 'superagent-studio-mcp', version: '0.4.0' }

  it('filters tools by scope and blocks unauthorized calls', async () => {
    const backend = createStubBackend()
    const tools = buildStudioMcpTools(backend)

    const init = await handleMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { meta, tools, scope: 'read' },
    )
    expect((init?.result as any)?.protocolVersion).toBe('2025-06-18')

    const notif = await handleMcpMessage(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { meta, tools, scope: 'read' },
    )
    expect(notif).toBeNull()

    const readList = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { meta, tools, scope: 'read' })
    const dispatchList = await handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { meta, tools, scope: 'dispatch' })
    const opsList = await handleMcpMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, { meta, tools, scope: 'ops' })

    expect((readList?.result as any).tools).toHaveLength(13)
    expect((dispatchList?.result as any).tools).toHaveLength(16)
    expect((opsList?.result as any).tools).toHaveLength(19)

    const denied = await handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'studio_project_lifecycle', arguments: { projectId: 'demo', action: 'restart' } },
      },
      { meta, tools, scope: 'dispatch' },
    )
    expect((denied?.result as any).isError).toBe(true)
    expect(backend.projectLifecycle).not.toHaveBeenCalled()

    const logs = await handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'studio_get_project_logs', arguments: { projectId: 'demo', lines: 100 } },
      },
      { meta, tools, scope: 'read' },
    )
    expect((logs?.result as any).content[0].text).not.toContain('sk-1234567890abcdef1234567890')
    expect((logs?.result as any).content[0].text).toContain('[REDACTED_KEY]')
  })

  it('enforces Streamable HTTP methods and cross-origin protections', async () => {
    const tools = buildStudioMcpTools(createStubBackend())

    const crossOrigin = makeMockRes()
    await handleMcpHttpRequest(
      { method: 'POST', headers: { host: '127.0.0.1:3091', origin: 'https://evil.example' } } as IncomingMessage,
      crossOrigin.res,
      { meta, tools, scope: 'read', readBody: async () => ({}) },
    )
    expect(crossOrigin.get().statusCode).toBe(403)

    const getRes = makeMockRes()
    await handleMcpHttpRequest(
      { method: 'GET', headers: { host: '127.0.0.1:3091' } } as IncomingMessage,
      getRes.res,
      { meta, tools, scope: 'read', readBody: async () => ({}) },
    )
    expect(getRes.get().statusCode).toBe(405)

    const okRes = makeMockRes()
    await handleMcpHttpRequest(
      { method: 'POST', headers: { host: '127.0.0.1:3091' } } as IncomingMessage,
      okRes.res,
      {
        meta,
        tools,
        scope: 'dispatch',
        readBody: async () => ({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: {
            name: 'studio_dispatch_task',
            arguments: { projectId: 'demo', title: 'Add dark mode', text: 'Implement dark theme' },
          },
        }),
      },
    )
    expect(okRes.get().statusCode).toBe(200)
    expect(JSON.parse(okRes.get().body).result.structuredContent.ok).toBe(true)
  })
})
