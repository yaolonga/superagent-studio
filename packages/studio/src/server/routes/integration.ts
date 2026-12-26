import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, posix } from 'node:path'
import { listDir } from '../infra/dsh-client.js'
import { LOGS, RUNTIME } from '../infra/exec.js'
import { rtReadText, rtStat } from '../infra/runtime.js'
import { handleMcpHttpRequest } from '../mcp/protocol.js'
import { buildStudioMcpTools, type McpToolBackend } from '../mcp/tools.js'
import {
  defaultDispatchStore,
  dispatchTaskToProject,
} from '../services/assistant/dispatches.js'
import {
  STUDIO_WRITE_OPS,
  executeStudioOperation,
  resolveStudioOperationSpec,
} from '../services/assistant/ops/registry.js'
import { projectClient } from '../services/assistant/ops/shared.js'
import type { AssistantStore } from '../services/assistant/store.js'
import { runChecks, runProfileChecks } from '../services/checks.js'
import type { ExecutionHub } from '../services/execution-hub/hub.js'
import { listHubClients } from '../services/execution-hub/store.js'
import {
  defaultIntegrationTokenStore,
  extractBearerToken,
  parseIntegrationScope,
  type IntegrationTokenStore,
} from '../services/integration-tokens.js'
import {
  overview,
  readProfileLifecycleTrace,
  serviceAction,
} from '../services/profile.js'
import { getStorageOverview, scanAllStorage } from '../services/storage/store.js'
import { listScaffolds } from '../services/scaffolds/catalog.js'
import { locateStudioPackage } from '../services/updates/studio/context.js'

const DEFAULT_INTEGRATION_CONVERSATION_ID = 'integration-mcp'

export interface IntegrationRouteContext {
  json(res: ServerResponse, status: number, body: unknown): void
  readBody(req: IncomingMessage, limit?: number): Promise<any>
  hub: ExecutionHub | null
  assistantStore: AssistantStore
  tokenStore?: IntegrationTokenStore
  listenAddress: string
  portForwardActiveCount(): number
  studioUpdateInProgress(): boolean
  withMutationGuard<T>(fn: () => Promise<T>): Promise<T>
  resolveProjectName(profileId: string): string
}

let cachedVersion: string | null = null
export function readStudioPackageVersion(): string {
  if (cachedVersion) return cachedVersion
  try {
    const pkg = JSON.parse(readFileSync(join(locateStudioPackage(), 'package.json'), 'utf8'))
    if (typeof pkg?.version === 'string' && pkg.version.trim()) {
      const version = pkg.version.trim()
      cachedVersion = version
      return version
    }
  } catch {
    /* fallback */
  }
  return '0.0.0'
}

function ensureIntegrationConversation(store: AssistantStore, conversationId?: string): string {
  const id = conversationId?.trim() || DEFAULT_INTEGRATION_CONVERSATION_ID
  const existing = store.getConversation(id)
  if (existing) return existing.id
  const now = new Date().toISOString()
  store.saveConversation({
    id,
    title: id === DEFAULT_INTEGRATION_CONVERSATION_ID ? '外部 CLI / MCP 协同' : `外部协同 ${id}`,
    messageCount: 0,
    pendingApprovals: 0,
    messages: [],
    approvals: [],
    createdAt: now,
    updatedAt: now,
  })
  return id
}

function listPendingApprovals(store: AssistantStore) {
  const now = Date.now()
  const items: Array<{
    id: string
    conversationId: string
    conversationTitle: string
    action: string
    projectId: string
    projectName: string
    reason: string
    summary: Array<{ key: string; value: string }>
    destructive: boolean
    createdAt: string
    expiresAt: string
  }> = []
  for (const summary of store.listConversations()) {
    if (!summary.pendingApprovals) continue
    const conv = store.getConversation(summary.id)
    if (!conv) continue
    for (const approval of conv.approvals) {
      if (approval.status !== 'pending' || Date.parse(approval.expiresAt) <= now) continue
      items.push({
        id: approval.id,
        conversationId: approval.conversationId,
        conversationTitle: conv.title,
        action: approval.action === 'studio_operation'
          ? (approval.operation?.op ?? 'studio_operation')
          : approval.action,
        projectId: approval.projectId,
        projectName: approval.projectName ?? approval.projectId,
        reason: approval.reason,
        summary: approval.operation?.summary ?? [],
        destructive: Boolean(approval.operation?.destructive),
        createdAt: approval.createdAt,
        expiresAt: approval.expiresAt,
      })
    }
  }
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

function listApprovableOperations(options?: { op?: string; query?: string }) {
  const targetOp = options?.op?.trim()
  if (targetOp) {
    const found = STUDIO_WRITE_OPS.find((def) => def.op === targetOp || def.toolName === targetOp)
    if (!found) return null
    return {
      operation: {
        op: found.op,
        toolName: found.toolName,
        label: found.label,
        destructive: Boolean(found.destructive),
        description: found.description,
        parameters: found.parameters,
      },
    }
  }
  const q = options?.query?.trim().toLowerCase()
  const filtered = q
    ? STUDIO_WRITE_OPS.filter((def) =>
      def.op.toLowerCase().includes(q)
      || def.label.toLowerCase().includes(q)
      || def.description.toLowerCase().includes(q))
    : STUDIO_WRITE_OPS
  return {
    total: filtered.length,
    operations: filtered.map((def) => ({
      op: def.op,
      label: def.label,
      ...(def.destructive ? { destructive: true } : {}),
    })),
    hint: '传 op 参数可查看该操作的完整 description 与 parameters schema。',
  }
}

async function readProjectLogs(projectId: string, linesRaw: number, requestedFile?: string) {
  const lines = Math.min(500, Math.max(50, Math.floor(linesRaw || 150)))
  const files = listDir(LOGS)
    .filter((entry) => entry.isFile() && entry.name.includes(`-${projectId}-`))
    .map((entry) => ({ name: entry.name, at: rtStat(posix.join(LOGS, entry.name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
  const chosen = (requestedFile && files.find((item) => item.name === requestedFile)) || files[0]
  const tail = chosen
    ? rtReadText(posix.join(LOGS, chosen.name)).split('\n').slice(-lines).join('\n')
    : '（没有日志）'
  return {
    file: chosen?.name ?? null,
    files: files.map((item) => item.name),
    tail,
    lifecycle: readProfileLifecycleTrace(projectId),
  }
}

export function createInProcessMcpBackend(ctx: IntegrationRouteContext): McpToolBackend {
  const tokens = ctx.tokenStore ?? defaultIntegrationTokenStore
  const findOpByKeyOrTool = (key: string) =>
    STUDIO_WRITE_OPS.find((def) => def.op === key || def.toolName === key)

  return {
    async getStatus() {
      const ov = await overview()
      const online = ov.profiles.filter((item) => item.health?.state === 'running' || item.health?.state === 'ready').length
      const storedClients = listHubClients()
      const hubNodes = ctx.hub ? ctx.hub.listNodes() : []
      return {
        version: readStudioPackageVersion(),
        listen: ctx.listenAddress,
        portForwardActivePorts: ctx.portForwardActiveCount(),
        projectsTotal: ov.profiles.length,
        projectsOnline: online,
        hubClientsTotal: storedClients.length,
        hubNodesConnected: hubNodes.filter((item) => item.nodeConnected).length,
        pendingApprovals: listPendingApprovals(ctx.assistantStore).length,
        activeMcpTokens: tokens.countActive(),
        updateInProgress: ctx.studioUpdateInProgress(),
      }
    },

    async listProjects() {
      const ov = await overview()
      return {
        projects: ov.profiles.map((profile) => ({
          projectId: profile.name,
          alias: profile.alias || null,
          serviceState: profile.health?.state ?? 'unknown',
          desiredState: profile.desired ?? null,
          port: profile.port ?? null,
          repository: profile.repository?.repo ?? null,
          branch: profile.branch ?? null,
          lastError: profile.health?.detail ?? null,
        })),
      }
    },

    async getProject(projectId) {
      const ov = await overview()
      const profile = ov.profiles.find((item) => item.name === projectId)
      if (!profile) throw new Error(`项目不存在：${projectId}`)
      return {
        projectId: profile.name,
        alias: profile.alias || null,
        serviceState: profile.health?.state ?? 'unknown',
        desiredState: profile.desired ?? null,
        port: profile.port ?? null,
        repository: profile.repository ?? null,
        branch: profile.branch ?? null,
        enabledSources: profile.enabledSources ?? null,
        health: profile.health ?? null,
        lifecycle: readProfileLifecycleTrace(projectId),
      }
    },

    async getProjectTickets(projectId, state, limit) {
      const client = await projectClient(projectId)
      const qs = new URLSearchParams({
        state: state || 'open',
        limit: String(Math.min(50, Math.max(1, limit || 20))),
      })
      return client.get(`tickets?${qs.toString()}`)
    },

    async getProjectThreads(projectId, filter, limit) {
      const client = await projectClient(projectId)
      const qs = new URLSearchParams({
        filter: filter || 'subscribed',
        limit: String(Math.min(50, Math.max(1, limit || 20))),
      })
      return client.get(`threads?${qs.toString()}`)
    },

    async getProjectLogs(projectId, lines, file) {
      return readProjectLogs(projectId, lines, file)
    },

    async listDispatches(filter) {
      return { dispatches: defaultDispatchStore.listDispatches(filter) }
    },

    async listExecutors() {
      if (!ctx.hub) return { clients: [], nodes: [] }
      const stored = listHubClients()
      const nodes = ctx.hub.listManagementNodes()
      const clients = stored.map((client) => {
        const nodeIds = client.type === 'executor'
          ? nodes.filter((node) => node.executorClientId === client.id).map((node) => node.nodeId)
          : nodes.filter((node) => ctx.hub!.attached(node.nodeId, client.id)).map((node) => node.nodeId)
        const projects = client.type === 'superagent'
          ? ctx.hub!.attachedProjects(client.id).map((entry) => ({
            ...entry,
            name: ctx.resolveProjectName(entry.profileId),
          }))
          : undefined
        return {
          ...client,
          connected: client.type === 'executor'
            ? nodes.some((node) => node.executorClientId === client.id && node.nodeConnected)
            : nodeIds.length > 0,
          nodeIds,
          ...(projects ? { projects } : {}),
        }
      })
      return { clients, nodes }
    },

    async getStorage() {
      if (!ctx.hub) return { error: 'ExecutionHub 未挂载', hosts: [] }
      return getStorageOverview(ctx.hub)
    },

    async runDoctor(projectId) {
      if (projectId) return runProfileChecks(RUNTIME, projectId)
      return runChecks(RUNTIME)
    },

    async listApprovals() {
      return { approvals: listPendingApprovals(ctx.assistantStore) }
    },

    async listOperations(filter) {
      const result = listApprovableOperations(filter)
      if (!result) {
        throw new Error(`未找到操作：${filter?.op}。请不传 op 调用 studio_list_operations 查看精简目录。`)
      }
      return result
    },

    async listScaffolds() {
      return { scaffolds: listScaffolds() }
    },

    async dispatchTask(input) {
      const conversationId = ensureIntegrationConversation(ctx.assistantStore, input.conversationId)
      const result = await dispatchTaskToProject({
        conversationId,
        projectId: input.projectId,
        title: input.title,
        text: input.text,
        followupOf: input.followupOf,
        origin: {
          kind: 'studio',
          ref: conversationId,
          displayName: '外部 MCP / CLI',
        },
        dispatchStore: defaultDispatchStore,
      })
      if (!result.ok) {
        return {
          ok: false,
          message: result.message,
          ...(result.needsEnable ? { needsEnable: true } : {}),
          ...(result.needsRestart ? { needsRestart: true } : {}),
          ...(result.dispatch ? { dispatch: result.dispatch } : {}),
        }
      }
      return result
    },

    async proposeOperation(input) {
      const def = findOpByKeyOrTool(input.op)
      if (!def) {
        throw new Error(`不支持的操作标识：${input.op}。请先调用 studio_list_operations 查看可用 op 列表。`)
      }
      const mergedArgs = input.reason && input.args.reason === undefined
        ? { ...input.args, reason: input.reason }
        : input.args
      const spec = await resolveStudioOperationSpec(def.toolName, mergedArgs)
      if (!spec) throw new Error(`无法解析操作定义：${input.op}`)
      const conversationId = ensureIntegrationConversation(ctx.assistantStore, input.conversationId)
      const approval = ctx.assistantStore.createApproval(conversationId, {
        action: spec.action,
        projectId: spec.projectId,
        projectName: spec.projectName,
        ...(spec.expectedState ? { expectedState: spec.expectedState } : {}),
        reason: input.reason ?? spec.reason,
        operation: spec.operation,
      })
      ctx.assistantStore.appendAudit({
        conversationId,
        approvalId: approval.id,
        kind: 'approval_created',
        name: def.toolName,
        projectId: approval.projectId,
        summary: `[外部集成] 提交待审批操作：${spec.operation.label}（${spec.projectName}）`,
      })
      return {
        ok: true,
        approvalId: approval.id,
        conversationId,
        status: approval.status,
        projectId: approval.projectId,
        projectName: approval.projectName,
        operation: {
          op: spec.operation.op,
          label: spec.operation.label,
          destructive: Boolean(spec.operation.destructive),
          summary: spec.operation.summary,
        },
        expiresAt: approval.expiresAt,
        message: '已提交至 Studio 人工审批队列，请在 Studio 网页助手或飞书审批卡片中确认后再执行。',
      }
    },

    async projectLifecycle(projectId, action) {
      if (ctx.studioUpdateInProgress()) {
        throw new Error('管理台正在更新，暂不能启停或重启项目，请稍后重试。')
      }
      return ctx.withMutationGuard(() => serviceAction(projectId, action, { origin: 'user' }))
    },

    async ticketAction(projectId, ticketId, action) {
      if (ctx.studioUpdateInProgress()) {
        throw new Error('管理台正在更新，暂不能操作工单，请稍后重试。')
      }
      return ctx.withMutationGuard(() => executeStudioOperation({
        op: 'ticket_action',
        label: '操作项目工单',
        summary: [],
        payload: { projectId, ticketId, action },
      }, { hub: ctx.hub }))
    },

    async scanStorage() {
      if (!ctx.hub) throw new Error('ExecutionHub 未挂载，无法执行空间扫描')
      return scanAllStorage(ctx.hub)
    },
  }
}

export async function routeMcpHttp(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: IntegrationRouteContext,
): Promise<boolean> {
  if (url.pathname !== '/mcp') return false
  const tokens = ctx.tokenStore ?? defaultIntegrationTokenStore
  const bearer = extractBearerToken(req)
  const record = bearer ? tokens.verify(bearer) : null
  if (!record) {
    res.writeHead(401, {
      'content-type': 'application/json; charset=utf-8',
      'www-authenticate': 'Bearer realm="superagent-studio-mcp"',
    })
    res.end(JSON.stringify({
      error: '缺少或无效的 MCP Bearer 令牌。请先执行 superagent-studio token create --label <名称> --scope read|dispatch|ops 创建令牌。',
    }))
    return true
  }
  const backend = createInProcessMcpBackend(ctx)
  const tools = buildStudioMcpTools(backend)
  await handleMcpHttpRequest(req, res, {
    meta: { name: 'superagent-studio-mcp', version: readStudioPackageVersion() },
    tools,
    scope: record.scope,
    readBody: ctx.readBody,
  })
  return true
}

export async function routeIntegration(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: IntegrationRouteContext,
): Promise<boolean> {
  const tokens = ctx.tokenStore ?? defaultIntegrationTokenStore

  // Scoped MCP token management (Studio cookie or PM_TOKEN bearer only)
  if (url.pathname === '/api/mcp/tokens' && req.method === 'GET') {
    const includeRevoked = url.searchParams.get('all') === '1'
    ctx.json(res, 200, { tokens: tokens.list(includeRevoked) })
    return true
  }
  if (url.pathname === '/api/mcp/tokens' && req.method === 'POST') {
    const body = await ctx.readBody(req)
    const scope = parseIntegrationScope(body?.scope, 'read')
    const created = tokens.create({ label: String(body?.label ?? ''), scope })
    ctx.json(res, 200, created)
    return true
  }
  const tokenMatch = /^\/api\/mcp\/tokens\/([^/]+)$/.exec(url.pathname)
  if (tokenMatch && req.method === 'DELETE') {
    const id = decodeURIComponent(tokenMatch[1]!)
    const revoked = tokens.revoke(id)
    if (!revoked) {
      ctx.json(res, 404, { error: '令牌不存在' })
      return true
    }
    ctx.json(res, 200, { token: revoked })
    return true
  }

  if (!url.pathname.startsWith('/api/integration/')) return false
  const backend = createInProcessMcpBackend(ctx)

  if (url.pathname === '/api/integration/status' && req.method === 'GET') {
    ctx.json(res, 200, await backend.getStatus())
    return true
  }
  if (url.pathname === '/api/integration/doctor' && req.method === 'GET') {
    const projectId = url.searchParams.get('projectId') || undefined
    ctx.json(res, 200, await backend.runDoctor(projectId))
    return true
  }
  if (url.pathname === '/api/integration/operations' && req.method === 'GET') {
    const op = url.searchParams.get('op') || undefined
    const query = url.searchParams.get('query') || undefined
    const result = listApprovableOperations({ op, query })
    if (!result) {
      ctx.json(res, 404, { error: `未找到操作：${op}` })
      return true
    }
    ctx.json(res, 200, result)
    return true
  }
  if (url.pathname === '/api/integration/approvals' && req.method === 'GET') {
    ctx.json(res, 200, await backend.listApprovals())
    return true
  }
  if (url.pathname === '/api/integration/approvals' && req.method === 'POST') {
    const body = await ctx.readBody(req)
    const result = await backend.proposeOperation({
      op: String(body?.op ?? ''),
      args: (body?.args && typeof body.args === 'object' && !Array.isArray(body.args)) ? body.args : {},
      ...(typeof body?.reason === 'string' ? { reason: body.reason } : {}),
      ...(typeof body?.conversationId === 'string' ? { conversationId: body.conversationId } : {}),
    })
    ctx.json(res, 200, result)
    return true
  }
  if (url.pathname === '/api/integration/dispatch' && req.method === 'POST') {
    const body = await ctx.readBody(req)
    const result = await backend.dispatchTask({
      projectId: String(body?.projectId ?? ''),
      title: String(body?.title ?? ''),
      text: String(body?.text ?? ''),
      ...(typeof body?.conversationId === 'string' ? { conversationId: body.conversationId } : {}),
      ...(typeof body?.followupOf === 'string' ? { followupOf: body.followupOf } : {}),
    })
    ctx.json(res, 200, result)
    return true
  }
  const dispatchMatch = /^\/api\/integration\/dispatches\/([^/]+)$/.exec(url.pathname)
  if (dispatchMatch && req.method === 'GET') {
    const id = decodeURIComponent(dispatchMatch[1]!)
    const dispatch = defaultDispatchStore.getDispatch(id)
    if (!dispatch) {
      ctx.json(res, 404, { error: '交接单不存在' })
      return true
    }
    ctx.json(res, 200, { dispatch })
    return true
  }
  const projectDetailMatch = /^\/api\/integration\/projects\/([^/]+)$/.exec(url.pathname)
  if (projectDetailMatch && req.method === 'GET') {
    const id = decodeURIComponent(projectDetailMatch[1]!)
    ctx.json(res, 200, await backend.getProject(id))
    return true
  }
  const ticketsMatch = /^\/api\/integration\/projects\/([^/]+)\/tickets$/.exec(url.pathname)
  if (ticketsMatch && req.method === 'GET') {
    const id = decodeURIComponent(ticketsMatch[1]!)
    const state = url.searchParams.get('state') || 'open'
    const limit = Number(url.searchParams.get('limit') || 20) || 20
    ctx.json(res, 200, await backend.getProjectTickets(id, state, limit))
    return true
  }
  const threadsMatch = /^\/api\/integration\/projects\/([^/]+)\/threads$/.exec(url.pathname)
  if (threadsMatch && req.method === 'GET') {
    const id = decodeURIComponent(threadsMatch[1]!)
    const filter = url.searchParams.get('filter') || 'subscribed'
    const limit = Number(url.searchParams.get('limit') || 20) || 20
    ctx.json(res, 200, await backend.getProjectThreads(id, filter, limit))
    return true
  }
  const ticketActionMatch = /^\/api\/integration\/projects\/([^/]+)\/ticket-action$/.exec(url.pathname)
  if (ticketActionMatch && req.method === 'POST') {
    const id = decodeURIComponent(ticketActionMatch[1]!)
    const body = await ctx.readBody(req)
    const action = body?.action === 'stop' ? 'stop' : body?.action === 'retry' ? 'retry' : null
    if (!action) {
      ctx.json(res, 400, { error: 'action 必须是 retry 或 stop' })
      return true
    }
    ctx.json(res, 200, await backend.ticketAction(id, String(body?.ticketId ?? ''), action))
    return true
  }

  ctx.json(res, 404, { error: 'integration route not found' })
  return true
}
