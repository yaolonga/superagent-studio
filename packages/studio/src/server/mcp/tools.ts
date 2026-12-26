import { z } from 'zod'
import { redactSecrets, truncateText } from '../services/assistant/store.js'
import type { McpToolDefinition } from './protocol.js'

const projectIdSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).refine(
  (value) => !value.includes('..'),
  '项目 ID 非法',
)
const ticketIdSchema = z.string().trim().regex(/^[A-Za-z0-9._-]{1,120}$/, '工单 ID 非法')
const dispatchIdSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{6,64}$/, '交接单 ID 非法')
const opKeySchema = z.string().trim().regex(/^[a-z0-9_]{2,64}$/, '操作标识非法')

const MAX_OUTPUT_CHARS = 12_000

export interface McpToolBackend {
  getStatus(): Promise<unknown>
  listProjects(): Promise<unknown>
  getProject(projectId: string): Promise<unknown>
  getProjectTickets(projectId: string, state: string, limit: number): Promise<unknown>
  getProjectThreads(projectId: string, filter: string, limit: number): Promise<unknown>
  getProjectLogs(projectId: string, lines: number, file?: string): Promise<unknown>
  listDispatches(filter: { projectId?: string; conversationId?: string }): Promise<unknown>
  listExecutors(): Promise<unknown>
  getStorage(): Promise<unknown>
  runDoctor(projectId?: string): Promise<unknown>
  listApprovals(): Promise<unknown>
  listOperations(filter?: { op?: string; query?: string }): Promise<unknown>
  listScaffolds?(): Promise<unknown>
  dispatchTask(input: {
    projectId: string
    title: string
    text: string
    conversationId?: string
    followupOf?: string
  }): Promise<unknown>
  proposeOperation(input: {
    op: string
    args: Record<string, unknown>
    reason?: string
    conversationId?: string
  }): Promise<unknown>
  projectLifecycle(projectId: string, action: 'start' | 'stop' | 'restart'): Promise<unknown>
  ticketAction(projectId: string, ticketId: string, action: 'retry' | 'stop'): Promise<unknown>
  scanStorage(): Promise<unknown>
}

function formatResult(value: unknown) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const sanitized = truncateText(redactSecrets(raw), MAX_OUTPUT_CHARS)
  let structured: Record<string, unknown> | undefined
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    try {
      const candidate = JSON.parse(redactSecrets(JSON.stringify(value)))
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        structured = candidate as Record<string, unknown>
      }
    } catch {
      structured = undefined
    }
  }
  return {
    content: [{ type: 'text' as const, text: sanitized }],
    ...(structured && JSON.stringify(structured).length <= MAX_OUTPUT_CHARS
      ? { structuredContent: structured }
      : {}),
  }
}

export function buildStudioMcpTools(backend: McpToolBackend): McpToolDefinition[] {
  return [
    {
      name: 'studio_status',
      title: 'Studio Status',
      description: '查看 SuperAgent Studio 当前运行状态、版本、监听地址、项目数量、待审批数量和执行器 Hub 连接概览。',
      requiredScope: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        z.object({}).strict().parse(raw ?? {})
        return formatResult(await backend.getStatus())
      },
    },
    {
      name: 'studio_list_projects',
      title: 'List Projects',
      description: '列出所有 Studio 项目及其运行状态、期望状态、端口、仓库和分支。',
      requiredScope: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        z.object({}).strict().parse(raw ?? {})
        return formatResult(await backend.listProjects())
      },
    },
    {
      name: 'studio_get_project',
      title: 'Get Project Diagnostics',
      description: '查询单个项目的健康状态、端口、仓库绑定、来源启用状态与最近异常详情。',
      requiredScope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '项目 ID（可通过 studio_list_projects 获取）' },
        },
        required: ['projectId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        const args = z.object({ projectId: projectIdSchema }).strict().parse(raw ?? {})
        return formatResult(await backend.getProject(args.projectId))
      },
    },
    {
      name: 'studio_get_project_tickets',
      title: 'Get Project Tickets',
      description: '查询指定运行中项目的工单列表，可按状态过滤（open/person/working/idle/ended）。',
      requiredScope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '项目 ID' },
          state: { type: 'string', enum: ['open', 'person', 'working', 'idle', 'ended'], description: '过滤状态，默认 open' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回数量上限（默认 20）' },
        },
        required: ['projectId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        const args = z.object({
          projectId: projectIdSchema,
          state: z.enum(['open', 'person', 'working', 'idle', 'ended']).default('open'),
          limit: z.number().int().min(1).max(50).default(20),
        }).strict().parse(raw ?? {})
        return formatResult(await backend.getProjectTickets(args.projectId, args.state, args.limit))
      },
    },
    {
      name: 'studio_get_project_threads',
      title: 'Get Project Threads',
      description: '查询指定运行中项目的触发消息线程列表。',
      requiredScope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '项目 ID' },
          filter: { type: 'string', enum: ['subscribed', 'evaluating', 'recent', 'all'], description: '过滤范围，默认 subscribed' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回数量上限（默认 20）' },
        },
        required: ['projectId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        const args = z.object({
          projectId: projectIdSchema,
          filter: z.enum(['subscribed', 'evaluating', 'recent', 'all']).default('subscribed'),
          limit: z.number().int().min(1).max(50).default(20),
        }).strict().parse(raw ?? {})
        return formatResult(await backend.getProjectThreads(args.projectId, args.filter, args.limit))
      },
    },
    {
      name: 'studio_get_project_logs',
      title: 'Get Project Logs',
      description: '读取指定项目最新日志尾部（自动脱敏并截断）。',
      requiredScope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '项目 ID' },
          lines: { type: 'integer', minimum: 50, maximum: 500, description: '返回最后多少行，默认 150' },
          file: { type: 'string', description: '可选，指定日志文件名' },
        },
        required: ['projectId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        const args = z.object({
          projectId: projectIdSchema,
          lines: z.number().int().min(50).max(500).default(150),
          file: z.string().trim().max(200).optional(),
        }).strict().parse(raw ?? {})
        return formatResult(await backend.getProjectLogs(args.projectId, args.lines, args.file))
      },
    },
    {
      name: 'studio_list_dispatches',
      title: 'List Task Dispatches',
      description: '查询通过 Studio 助手 / CLI / MCP 发起的任务交接记录及状态。',
      requiredScope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '可选，按项目 ID 过滤' },
          conversationId: { type: 'string', description: '可选，按会话 ID 过滤' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        const args = z.object({
          projectId: projectIdSchema.optional(),
          conversationId: z.string().trim().regex(/^[A-Za-z0-9_-]{6,64}$/).optional(),
        }).strict().parse(raw ?? {})
        return formatResult(await backend.listDispatches(args))
      },
    },
    {
      name: 'studio_list_executors',
      title: 'List Executor Hub Nodes',
      description: '查询 Studio Execution Hub 中已连接的远程执行器节点、在线状态和接入的项目。',
      requiredScope: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        z.object({}).strict().parse(raw ?? {})
        return formatResult(await backend.listExecutors())
      },
    },
    {
      name: 'studio_get_storage',
      title: 'Get Storage Usage Overview',
      description: '读取主机及已接入 Hub 节点的磁盘与项目 Worktree 空间占用概览（只读快照）。',
      requiredScope: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        z.object({}).strict().parse(raw ?? {})
        return formatResult(await backend.getStorage())
      },
    },
    {
      name: 'studio_run_doctor',
      title: 'Run Environment Doctor',
      description: '运行 Studio 全局或指定项目的环境体检诊断，返回问题与修复提示。',
      requiredScope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '可选，传入则只体检该项目' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        const args = z.object({ projectId: projectIdSchema.optional() }).strict().parse(raw ?? {})
        return formatResult(await backend.runDoctor(args.projectId))
      },
    },
    {
      name: 'studio_list_approvals',
      title: 'List Pending Approvals',
      description: '列出当前等待人工确认的 Studio 审批单（可在网页端或飞书卡片审批）。',
      requiredScope: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        z.object({}).strict().parse(raw ?? {})
        return formatResult(await backend.listApprovals())
      },
    },
    {
      name: 'studio_list_operations',
      title: 'List Approvable Operations',
      description: '查询可通过 studio_propose_operation 提交到人工审批队列的 Studio 操作：不传 op 返回精简目录（可按 query 过滤）；传入 op 返回该操作的完整说明与参数 Schema。',
      requiredScope: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', description: '可选，传入单个 op 标识或 toolName 查看完整参数 Schema' },
          query: { type: 'string', description: '可选，按关键词过滤目录' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        const args = z.object({
          op: z.string().trim().min(1).max(80).optional(),
          query: z.string().trim().min(1).max(60).optional(),
        }).strict().parse(raw ?? {})
        return formatResult(await backend.listOperations(args))
      },
    },
    {
      name: 'studio_list_scaffolds',
      title: 'List Development Scaffolds',
      description: '列出可用于初始化新空仓库的项目开发模板（脚手架），包含变量要求、依赖工具链和推荐工作流。',
      requiredScope: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        z.object({}).strict().parse(raw ?? {})
        return formatResult(backend.listScaffolds ? await backend.listScaffolds() : { scaffolds: [] })
      },
    },
    {
      name: 'studio_dispatch_task',
      title: 'Dispatch Task to Project',
      description: '向已启用「Studio 助手」来源的项目派发新任务。任务会进入 SuperAgent 标准评估与执行流，并在原会话/飞书接收回调。',
      requiredScope: 'dispatch',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '目标项目 ID' },
          title: { type: 'string', minLength: 1, maxLength: 160, description: '简明任务标题' },
          text: { type: 'string', minLength: 1, maxLength: 8000, description: '完整任务需求、验收条件和上下文' },
          conversationId: { type: 'string', description: '可选，归属的 Studio 会话 ID（默认 integration-mcp）' },
        },
        required: ['projectId', 'title', 'text'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: async (raw) => {
        const args = z.object({
          projectId: projectIdSchema,
          title: z.string().trim().min(1).max(160),
          text: z.string().trim().min(1).max(8000),
          conversationId: z.string().trim().regex(/^[A-Za-z0-9_-]{6,64}$/).optional(),
        }).strict().parse(raw ?? {})
        return formatResult(await backend.dispatchTask(args))
      },
    },
    {
      name: 'studio_dispatch_followup',
      title: 'Send Dispatch Follow-up',
      description: '针对已存在的交接单追加需求或补充上下文，直通对应项目线程。',
      requiredScope: 'dispatch',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '目标项目 ID' },
          dispatchId: { type: 'string', description: '原交接单 ID（可通过 studio_list_dispatches 获取）' },
          title: { type: 'string', minLength: 1, maxLength: 160, description: '可选，追问标题' },
          text: { type: 'string', minLength: 1, maxLength: 8000, description: '追加需求内容' },
        },
        required: ['projectId', 'dispatchId', 'text'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: async (raw) => {
        const args = z.object({
          projectId: projectIdSchema,
          dispatchId: dispatchIdSchema,
          title: z.string().trim().min(1).max(160).optional(),
          text: z.string().trim().min(1).max(8000),
        }).strict().parse(raw ?? {})
        return formatResult(await backend.dispatchTask({
          projectId: args.projectId,
          followupOf: args.dispatchId,
          title: args.title ?? `追问 ${args.dispatchId}`,
          text: args.text,
        }))
      },
    },
    {
      name: 'studio_propose_operation',
      title: 'Propose Operation for Approval',
      description: '向 Studio 人工审批队列提交管理操作（如改模型、改来源、删项目、更新等）。本工具绝不直接执行，需用户在 Studio 网页或飞书确认后才会执行。',
      requiredScope: 'dispatch',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', description: '操作标识（请先调用 studio_list_operations 查看合法值）' },
          args: { type: 'object', description: '传给该操作的参数对象', additionalProperties: true },
          reason: { type: 'string', description: '可选，说明发起此操作的原因' },
          conversationId: { type: 'string', description: '可选，关联的 Studio 会话 ID' },
        },
        required: ['op', 'args'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: async (raw) => {
        const args = z.object({
          op: opKeySchema,
          args: z.record(z.string(), z.unknown()),
          reason: z.string().trim().max(240).optional(),
          conversationId: z.string().trim().regex(/^[A-Za-z0-9_-]{6,64}$/).optional(),
        }).strict().parse(raw ?? {})
        return formatResult(await backend.proposeOperation(args))
      },
    },
    {
      name: 'studio_project_lifecycle',
      title: 'Control Project Lifecycle',
      description: '启动、停止或重启指定项目（需要 ops 权限）。',
      requiredScope: 'ops',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '项目 ID' },
          action: { type: 'string', enum: ['start', 'stop', 'restart'], description: '生命周期动作' },
        },
        required: ['projectId', 'action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      handler: async (raw) => {
        const args = z.object({
          projectId: projectIdSchema,
          action: z.enum(['start', 'stop', 'restart']),
        }).strict().parse(raw ?? {})
        return formatResult(await backend.projectLifecycle(args.projectId, args.action))
      },
    },
    {
      name: 'studio_ticket_action',
      title: 'Retry or Stop Ticket',
      description: '对运行中项目的指定工单执行重试（retry）或停止（stop）（需要 ops 权限）。',
      requiredScope: 'ops',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '项目 ID' },
          ticketId: { type: 'string', description: '工单 ID' },
          action: { type: 'string', enum: ['retry', 'stop'], description: 'retry 或 stop' },
        },
        required: ['projectId', 'ticketId', 'action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      handler: async (raw) => {
        const args = z.object({
          projectId: projectIdSchema,
          ticketId: ticketIdSchema,
          action: z.enum(['retry', 'stop']),
        }).strict().parse(raw ?? {})
        return formatResult(await backend.ticketAction(args.projectId, args.ticketId, args.action))
      },
    },
    {
      name: 'studio_scan_storage',
      title: 'Trigger Storage Scan',
      description: '立即触发主机与已接入 Hub 节点的磁盘及 Worktree 空间扫描（需要 ops 权限）。',
      requiredScope: 'ops',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (raw) => {
        z.object({}).strict().parse(raw ?? {})
        return formatResult(await backend.scanStorage())
      },
    },
  ]
}
