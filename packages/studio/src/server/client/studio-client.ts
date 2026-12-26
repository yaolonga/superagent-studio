import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { localServerUrl } from '../../shared/server-address.js'
import { PATHS } from '../infra/exec.js'
import { IS_WIN_HOST, WSL_INFO, rtExists, rtReadText } from '../infra/runtime.js'
import type { IntegrationScope } from '../services/integration-tokens.js'
import { readServerSettings, resolveServerSettings } from '../services/server-settings.js'

export class StudioClientError extends Error {
  readonly status?: number
  readonly exitCode: number

  constructor(message: string, options: { status?: number; exitCode?: number } = {}) {
    super(message)
    this.name = 'StudioClientError'
    this.status = options.status
    this.exitCode = options.exitCode ?? (options.status === 401 || options.status === 403 ? 3 : 1)
  }
}

export interface StudioClientConfig {
  baseUrl: string
  token: string
  timeoutMs?: number
}

export interface ResolveStudioClientOptions {
  url?: string
  token?: string
  host?: string
  port?: string
  timeoutMs?: number
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new StudioClientError(`无效的 Studio 地址：${raw}`, { exitCode: 2 })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new StudioClientError(`Studio 地址只支持 http 或 https：${raw}`, { exitCode: 2 })
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '')
}

function readLocalAccessToken(): string {
  const envToken = process.env.SUPERAGENT_STUDIO_TOKEN?.trim() || process.env.PM_TOKEN?.trim()
  if (envToken) return envToken
  if (!IS_WIN_HOST || WSL_INFO.available) {
    try {
      if (rtExists(PATHS.tokenFile)) {
        const value = rtReadText(PATHS.tokenFile).trim()
        if (value) return value
      }
    } catch {
      /* fallback below */
    }
  }
  const fallback = join(homedir(), '.superagent-studio', 'token')
  try {
    if (existsSync(fallback)) {
      const value = readFileSync(fallback, 'utf8').trim()
      if (value) return value
    }
  } catch {
    /* handled below */
  }
  throw new StudioClientError(
    '未找到 Studio 访问密钥；请先启动 superagent-studio，或通过 --token / SUPERAGENT_STUDIO_TOKEN 传入密钥。',
    { exitCode: 3 },
  )
}

export function resolveStudioBaseUrl(options: Pick<ResolveStudioClientOptions, 'url' | 'host' | 'port'> = {}): string {
  const explicitUrl = options.url?.trim() || process.env.SUPERAGENT_STUDIO_URL?.trim()
  if (explicitUrl) return normalizeBaseUrl(explicitUrl)
  const saved = readServerSettings(PATHS.configDir)
  const listener = resolveServerSettings(
    { host: options.host, port: options.port },
    { HOST: process.env.HOST, PORT: process.env.PORT },
    saved.saved,
  )
  return normalizeBaseUrl(localServerUrl(listener))
}

export function resolveStudioClientConfig(options: ResolveStudioClientOptions = {}): StudioClientConfig {
  const baseUrl = resolveStudioBaseUrl(options)
  const token = options.token?.trim() || readLocalAccessToken()
  return {
    baseUrl,
    token,
    timeoutMs: options.timeoutMs ?? 20_000,
  }
}

export interface StudioHttpClient {
  readonly baseUrl: string
  request<T = unknown>(
    path: string,
    options?: { method?: string; body?: unknown; timeoutMs?: number },
  ): Promise<T>
  status(): Promise<any>
  overview(): Promise<any>
  doctor(projectId?: string): Promise<any>
  projectDetail(projectId: string): Promise<any>
  projectAction(projectId: string, action: 'start' | 'stop' | 'restart'): Promise<any>
  projectTickets(projectId: string, state?: string, limit?: number): Promise<any>
  projectThreads(projectId: string, filter?: string, limit?: number): Promise<any>
  projectLogs(projectId: string, lines?: number, file?: string): Promise<any>
  ticketAction(projectId: string, ticketId: string, action: 'retry' | 'stop'): Promise<any>
  listDispatches(filter?: { projectId?: string; conversationId?: string }): Promise<any>
  getDispatch(dispatchId: string): Promise<any>
  sendDispatch(input: {
    projectId: string
    title: string
    text: string
    conversationId?: string
    followupOf?: string
  }): Promise<any>
  listExecutors(): Promise<any>
  storageOverview(): Promise<any>
  storageScan(): Promise<any>
  listApprovals(): Promise<any>
  listOperations(filter?: { op?: string; query?: string }): Promise<any>
  listScaffolds(): Promise<any>
  getScaffold(id: string): Promise<any>
  checkScaffoldTools(id: string): Promise<any>
  previewScaffold(id: string, variables?: Record<string, unknown>): Promise<any>
  proposeOperation(input: {
    op: string
    args: Record<string, unknown>
    reason?: string
    conversationId?: string
  }): Promise<any>
  listTokens(includeRevoked?: boolean): Promise<any>
  createToken(label: string, scope: IntegrationScope): Promise<any>
  revokeToken(id: string): Promise<any>
}

export function createStudioHttpClient(config: StudioClientConfig): StudioHttpClient {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  const defaultTimeoutMs = config.timeoutMs ?? 20_000

  async function request<T = unknown>(
    path: string,
    options: { method?: string; body?: unknown; timeoutMs?: number } = {},
  ): Promise<T> {
    const method = options.method ?? 'GET'
    const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`
    const headers: Record<string, string> = {
      authorization: `Bearer ${config.token}`,
      accept: 'application/json',
    }
    let body: string | undefined
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(options.body)
    }
    let response: Response
    try {
      response = await fetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(options.timeoutMs ?? defaultTimeoutMs),
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new StudioClientError(
        `无法连接到 Studio（${baseUrl}）：${detail}。请确认 Studio 正在运行，或通过 --url 指定地址。`,
        { exitCode: 3 },
      )
    }
    const text = await response.text()
    let data: any = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = { raw: text.slice(0, 500) }
      }
    }
    if (!response.ok) {
      const errMsg = typeof data?.error === 'string'
        ? data.error
        : typeof data?.message === 'string'
          ? data.message
          : `HTTP ${response.status}`
      const exitCode = response.status === 401 || response.status === 403
        ? 3
        : response.status === 400
          ? 2
          : response.status === 409
            ? 4
            : 1
      throw new StudioClientError(
        response.status === 401
          ? `Studio 鉴权失败（HTTP 401）：请核对 --token / SUPERAGENT_STUDIO_TOKEN 或重启后的密钥。`
          : errMsg,
        { status: response.status, exitCode },
      )
    }
    return data as T
  }

  return {
    baseUrl,
    request,
    status: () => request('/api/integration/status'),
    overview: () => request('/api/overview'),
    doctor: (projectId) => request(
      projectId
        ? `/api/integration/doctor?projectId=${encodeURIComponent(projectId)}`
        : '/api/doctor',
    ),
    projectDetail: (projectId) => request(`/api/integration/projects/${encodeURIComponent(projectId)}`),
    projectAction: (projectId, action) => request(
      `/api/profiles/${encodeURIComponent(projectId)}/service`,
      { method: 'POST', body: { action }, timeoutMs: 60_000 },
    ),
    projectTickets: (projectId, state = 'open', limit = 20) => request(
      `/api/integration/projects/${encodeURIComponent(projectId)}/tickets?state=${encodeURIComponent(state)}&limit=${encodeURIComponent(String(limit))}`,
    ),
    projectThreads: (projectId, filter = 'subscribed', limit = 20) => request(
      `/api/integration/projects/${encodeURIComponent(projectId)}/threads?filter=${encodeURIComponent(filter)}&limit=${encodeURIComponent(String(limit))}`,
    ),
    projectLogs: (projectId, lines = 200, file) => {
      const qs = new URLSearchParams({ lines: String(lines) })
      if (file) qs.set('file', file)
      return request(`/api/profiles/${encodeURIComponent(projectId)}/logs?${qs.toString()}`)
    },
    ticketAction: (projectId, ticketId, action) => request(
      `/api/integration/projects/${encodeURIComponent(projectId)}/ticket-action`,
      { method: 'POST', body: { ticketId, action } },
    ),
    listDispatches: (filter) => {
      const qs = new URLSearchParams()
      if (filter?.projectId) qs.set('projectId', filter.projectId)
      if (filter?.conversationId) qs.set('conversationId', filter.conversationId)
      const suffix = qs.toString()
      return request(`/api/assistant/dispatches${suffix ? `?${suffix}` : ''}`)
    },
    getDispatch: (dispatchId) => request(`/api/integration/dispatches/${encodeURIComponent(dispatchId)}`),
    sendDispatch: (input) => request('/api/integration/dispatch', { method: 'POST', body: input, timeoutMs: 25_000 }),
    listExecutors: () => request('/api/execution-hub'),
    storageOverview: () => request('/api/storage'),
    storageScan: () => request('/api/storage/scan', { method: 'POST', timeoutMs: 90_000 }),
    listApprovals: () => request('/api/integration/approvals'),
    listOperations: (filter) => {
      const qs = new URLSearchParams()
      if (filter?.op) qs.set('op', filter.op)
      if (filter?.query) qs.set('query', filter.query)
      const suffix = qs.toString()
      return request(`/api/integration/operations${suffix ? `?${suffix}` : ''}`)
    },
    listScaffolds: () => request('/api/scaffolds'),
    getScaffold: (id) => request(`/api/scaffolds/${encodeURIComponent(id)}`),
    checkScaffoldTools: (id) => request(`/api/scaffolds/${encodeURIComponent(id)}/check-tools`, { method: 'POST', timeoutMs: 30_000 }),
    previewScaffold: (id, variables = {}) => request(`/api/scaffolds/${encodeURIComponent(id)}/preview`, { method: 'POST', body: { variables } }),
    proposeOperation: (input) => request('/api/integration/approvals', { method: 'POST', body: input }),
    listTokens: (includeRevoked = false) => request(`/api/mcp/tokens${includeRevoked ? '?all=1' : ''}`),
    createToken: (label, scope) => request('/api/mcp/tokens', { method: 'POST', body: { label, scope } }),
    revokeToken: (id) => request(`/api/mcp/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  }
}
