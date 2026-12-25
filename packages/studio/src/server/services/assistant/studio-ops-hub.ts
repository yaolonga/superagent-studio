import type { AgentTool } from '@earendil-works/pi-agent-core'
import { z } from 'zod'
import type { AssistantToolTier } from '../../../shared/assistant.js'
import { listHubConnectionAddresses } from '../execution-hub/connection-addresses.js'
import type { ExecutionHub } from '../execution-hub/hub.js'
import { listHubClients } from '../execution-hub/store.js'
import { HOST, PORT } from '../../infra/exec.js'
import { latestBootstrapJob, startBootstrapJob } from '../bootstrap.js'
import {
  listDingtalkChats,
  listDingtalkUsers,
  listFeishuChats,
  probeDingtalk,
  probeFeishu,
} from '../identity.js'
import { getAgentRuntimeRegistry, runLocalAgentAction } from '../local-agents/index.js'
import { serviceAction } from '../profile.js'
import { redactSecrets, truncateText } from './store.js'
import type { StudioOpExecContext, StudioWriteOpDef } from './studio-ops.js'

const agentIdSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, '智能体标识非法')
const hubIdSchema = z.string().trim().min(1).max(120).refine(
  (value) => !/[\r\n\0]/.test(value),
  'Hub 标识含非法字符',
)
const optionalIdentitySchema = z.string().trim().max(80).regex(/^[A-Za-z0-9._-]*$/, '身份标识非法').optional()

function textResult(value: unknown, details?: unknown) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  const sanitized = truncateText(redactSecrets(raw), 4000)
  return {
    content: [{ type: 'text' as const, text: sanitized }],
    details: details ?? value,
  }
}

function requireHub(ctx?: StudioOpExecContext): ExecutionHub {
  if (!ctx?.hub) throw new Error('当前上下文未挂载 ExecutionHub，无法执行远程执行器节点操作')
  return ctx.hub
}

function buildRestartDeps(restartIdle?: boolean) {
  if (restartIdle === false) return undefined
  return {
    restartProfile: (name: string) => serviceAction(name, 'restart', { origin: 'maintenance' }),
  }
}

function defineOp<T extends z.ZodTypeAny>(def: StudioWriteOpDef<T>): StudioWriteOpDef {
  return def as unknown as StudioWriteOpDef
}

const globalTarget = async () => ({ projectId: 'global', projectName: 'Studio 全局' })

export const STUDIO_HUB_WRITE_OPS: readonly StudioWriteOpDef[] = [
  defineOp({
    toolName: 'propose_hub_node_lifecycle',
    op: 'hub_node_lifecycle',
    label: '控制远程执行器节点',
    description: '对已连接到 ExecutionHub 的远程节点执行启动（start）、重启（restart）或停止（stop）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: '远程节点 ID' },
        action: { type: 'string', enum: ['start', 'restart', 'stop'], description: '生命周期动作' },
        reason: { type: 'string', description: '操作原因' },
      },
      required: ['nodeId', 'action', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      nodeId: hubIdSchema,
      action: z.enum(['start', 'restart', 'stop']),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => ({ projectId: args.nodeId, projectName: `节点 ${args.nodeId}` }),
    summarize: (args) => [
      { key: '节点 ID', value: args.nodeId },
      { key: '动作', value: args.action === 'start' ? '启动节点' : args.action === 'restart' ? '重启节点' : '停止节点' },
    ],
    toPayload: (args) => ({ nodeId: args.nodeId, action: args.action }),
    execute: async (payload, ctx) => {
      const hub = requireHub(ctx)
      const action = payload.action as 'start' | 'restart' | 'stop'
      await hub.lifecycleNode(String(payload.nodeId), action)
      const verb = action === 'start' ? '启动' : action === 'restart' ? '重启' : '停止'
      return { ok: true, message: `已向远程节点「${payload.nodeId}」发送${verb}指令。` }
    },
  }),

  defineOp({
    toolName: 'propose_hub_node_self_update',
    op: 'hub_node_self_update',
    label: '远程节点自更新',
    destructive: true,
    description: '触发已连接的远程执行器节点（AgentHost）执行自更新（过程会短暂重启该节点）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: '远程节点 ID' },
        version: { type: 'string', description: '可选，目标版本号' },
        registry: { type: 'string', description: '可选，npm registry 地址（仅限 http/https）' },
        reason: { type: 'string', description: '更新原因' },
      },
      required: ['nodeId', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      nodeId: hubIdSchema,
      version: z.string().trim().max(64).optional(),
      registry: z.string().trim().url('registry 必须是合法 URL').refine(
        (v) => /^https?:\/\//i.test(v),
        'registry 仅支持 http/https',
      ).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: async (args) => ({ projectId: args.nodeId, projectName: `节点 ${args.nodeId}` }),
    summarize: (args) => [
      { key: '节点 ID', value: args.nodeId },
      { key: '目标版本', value: args.version || '最新版本' },
      ...(args.registry ? [{ key: '源地址', value: args.registry }] : []),
    ],
    toPayload: (args) => ({
      nodeId: args.nodeId,
      ...(args.version ? { version: args.version } : {}),
      ...(args.registry ? { registry: args.registry } : {}),
    }),
    execute: async (payload, ctx) => {
      const hub = requireHub(ctx)
      const res = await hub.selfUpdateNode(String(payload.nodeId), {
        action: 'apply',
        ...(typeof payload.version === 'string' && payload.version ? { version: payload.version } : {}),
        ...(typeof payload.registry === 'string' && payload.registry ? { registry: payload.registry } : {}),
      })
      return { ok: true, message: `已触发远程节点「${payload.nodeId}」自更新：${truncateText(redactSecrets(JSON.stringify(res)), 300)}` }
    },
  }),

  defineOp({
    toolName: 'propose_revoke_hub_client',
    op: 'hub_client_revoke',
    label: '吊销 Hub 客户端凭据',
    destructive: true,
    description: '吊销指定的 ExecutionHub 客户端凭据并立即断开其关联节点/控制器连接。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        clientId: { type: 'string', description: 'Hub 客户端 ID' },
        reason: { type: 'string', description: '吊销原因' },
      },
      required: ['clientId', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      clientId: hubIdSchema,
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '客户端 ID', value: args.clientId }],
    toPayload: (args) => ({ clientId: args.clientId }),
    execute: async (payload, ctx) => {
      const hub = requireHub(ctx)
      const ok = hub.revokeClient(String(payload.clientId))
      return ok
        ? { ok: true, message: `已吊销 Hub 客户端「${payload.clientId}」并断开相关连接。` }
        : { ok: false, message: `未找到 Hub 客户端「${payload.clientId}」。` }
    },
  }),

  defineOp({
    toolName: 'propose_save_local_agent_execution_defaults',
    op: 'local_agent_defaults_save',
    label: '保存智能体默认执行参数',
    description: '修改本机智能体 CLI 的默认执行参数（使用 revision 乐观锁校验）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '智能体标识' },
        revision: { type: 'string', description: '可选，当前配置 revision（留空自动读取）' },
        values: { type: 'object', description: '要保存的默认参数键值对象' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['id', 'values', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      id: agentIdSchema,
      revision: z.string().trim().max(120).optional(),
      values: z.record(z.string(), z.unknown()),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '智能体 CLI', value: args.id },
      { key: '变更字段', value: Object.keys(args.values).join(', ') || '（清空）' },
    ],
    toPayload: (args) => ({
      id: args.id,
      ...(args.revision !== undefined ? { revision: args.revision } : {}),
      values: args.values,
    }),
    execute: async (payload) => {
      const registry = getAgentRuntimeRegistry()
      const id = String(payload.id)
      const current = registry.executionDefaults(id)
      const revision = typeof payload.revision === 'string' && payload.revision ? payload.revision : current.snapshot.revision
      registry.saveExecutionDefaults(id, revision, payload.values as Record<string, unknown>)
      return { ok: true, message: `已更新本机智能体「${id}」的默认执行参数（可在项目设置中按需同步）。` }
    },
  }),

  defineOp({
    toolName: 'propose_restore_local_agent',
    op: 'local_agent_restore',
    label: '还原智能体 CLI 配置备份',
    description: '将指定本机智能体 CLI 的配置还原到指定备份版本。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '智能体标识' },
        backupId: { type: 'string', description: '备份 ID' },
        restartIdle: { type: 'boolean', description: '可选，是否自动重启空闲中的受影响项目（默认 true）' },
        reason: { type: 'string', description: '还原原因' },
      },
      required: ['id', 'backupId', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      id: agentIdSchema,
      backupId: z.string().trim().min(1).max(120).refine((v) => !/[\\/\0]|\.\./.test(v), '备份 ID 非法'),
      restartIdle: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '智能体 CLI', value: args.id },
      { key: '目标备份', value: args.backupId },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const restartIdle = payload.restartIdle !== false
      const res = await runLocalAgentAction('restore', String(payload.id), {
        backupId: String(payload.backupId),
        restartIdle,
        restartDeps: buildRestartDeps(restartIdle),
      })
      return { ok: Boolean(res.ok), message: res.message }
    },
  }),

  defineOp({
    toolName: 'propose_start_bootstrap',
    op: 'bootstrap_start',
    label: '启动运行时初始化任务',
    description: '在 WSL/Linux 运行根启动 init.sh 初始化工具链，或升级内置 Node 运行时（可配合 get_bootstrap_status 查看进度）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        withLark: { type: 'boolean', description: '可选，是否一并安装飞书 CLI（lark-cli）' },
        withBrowser: { type: 'boolean', description: '可选，是否一并安装无头浏览器与中文字体（chromium + fonts-noto-cjk）' },
        upgradeNode: { type: 'boolean', description: '可选，是否仅升级内置 Node 运行时' },
        reason: { type: 'string', description: '操作原因' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    schema: z.object({
      withLark: z.boolean().optional(),
      withBrowser: z.boolean().optional(),
      upgradeNode: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{
      key: '任务类型',
      value: args.upgradeNode
        ? '升级内置 Node 运行时'
        : [
            '初始化运行时',
            args.withLark ? '含 lark-cli' : '',
            args.withBrowser ? '含无头浏览器' : '',
          ].filter(Boolean).join('（') + (args.withLark || args.withBrowser ? '）' : ''),
    }],
    toPayload: (args) => ({
      withLark: Boolean(args.withLark),
      withBrowser: Boolean(args.withBrowser),
      upgradeNode: Boolean(args.upgradeNode),
    }),
    execute: async (payload) => {
      const job = startBootstrapJob({
        withLark: Boolean(payload.withLark),
        withBrowser: Boolean(payload.withBrowser),
        upgradeNode: Boolean(payload.upgradeNode),
      })
      return {
        ok: true,
        message: `已启动运行环境任务（任务 ID：${job.id}，状态：${job.status}），可调用 get_bootstrap_status 查询进度。`,
      }
    },
  }),
]

export const STUDIO_HUB_READ_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = {
  list_hub_clients: { tier: 'read', label: '读取 Hub 客户端与接入地址' },
  check_hub_node_update: { tier: 'read', label: '检查远程节点更新' },
  get_local_agent_execution_defaults: { tier: 'read', label: '读取智能体默认执行参数' },
  probe_feishu: { tier: 'read', label: '探测飞书机器人连接' },
  probe_dingtalk: { tier: 'read', label: '探测钉钉机器人连接' },
  list_feishu_chats: { tier: 'read', label: '读取飞书群列表' },
  list_dingtalk_chats: { tier: 'read', label: '读取钉钉群列表' },
  list_dingtalk_users: { tier: 'read', label: '读取钉钉成员列表' },
  get_bootstrap_status: { tier: 'read', label: '读取运行时初始化状态' },
}

export function buildStudioHubReadTools(hub?: ExecutionHub | null): AgentTool<any>[] {
  return [
    {
      name: 'list_hub_clients',
      label: '读取 Hub 客户端与接入地址',
      description: '列出 ExecutionHub 已登记的客户端元数据（不含任何令牌）、节点连接状态和可复制的接入地址。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const stored = listHubClients()
        const nodes = hub ? hub.listManagementNodes() : []
        const clients = stored.map((client) => {
          const nodeIds = client.type === 'executor'
            ? nodes.filter((node) => node.executorClientId === client.id).map((node) => node.nodeId)
            : nodes.filter((node) => hub?.attached(node.nodeId, client.id)).map((node) => node.nodeId)
          return {
            id: client.id,
            name: client.name,
            type: client.type,
            createdAt: client.createdAt,
            revokedAt: client.revokedAt ?? null,
            connected: client.type === 'executor'
              ? nodes.some((node) => node.executorClientId === client.id && node.nodeConnected)
              : nodeIds.length > 0,
            nodeIds,
          }
        })
        return textResult({
          clients,
          nodeCount: nodes.length,
          connectionAddresses: listHubConnectionAddresses(HOST, PORT, 'ws'),
        })
      },
    },
    {
      name: 'check_hub_node_update',
      label: '检查远程节点更新',
      description: '向已连接的指定远程执行器节点发起自更新版本检查。',
      parameters: {
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: '远程节点 ID' },
          refresh: { type: 'boolean', description: '可选，是否跳过节点端缓存重新检查' },
        },
        required: ['nodeId'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({
          nodeId: hubIdSchema,
          refresh: z.boolean().optional(),
        }).strict().parse(raw ?? {})
        if (!hub) return textResult({ ok: false, error: '当前上下文未挂载 ExecutionHub' })
        return textResult(await hub.selfUpdateNode(args.nodeId, { action: 'check', refresh: Boolean(args.refresh) }))
      },
    },
    {
      name: 'get_local_agent_execution_defaults',
      label: '读取智能体默认执行参数',
      description: '读取指定本机智能体 CLI 当前保存的默认执行参数和表单 schema。',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: '智能体标识' } },
        required: ['id'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ id: agentIdSchema }).strict().parse(raw ?? {})
        return textResult(getAgentRuntimeRegistry().executionDefaults(args.id))
      },
    },
    {
      name: 'probe_feishu',
      label: '探测飞书机器人连接',
      description: '探测飞书 CLI 与机器人身份连通性（不返回任何密钥）。',
      parameters: {
        type: 'object',
        properties: { identityRef: { type: 'string', description: '可选，机器人身份标识' } },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ identityRef: optionalIdentitySchema }).strict().parse(raw ?? {})
        return textResult(await probeFeishu(args.identityRef ?? null))
      },
    },
    {
      name: 'probe_dingtalk',
      label: '探测钉钉机器人连接',
      description: '探测钉钉机器人身份连通性（不返回任何密钥）。',
      parameters: {
        type: 'object',
        properties: { identityRef: { type: 'string', description: '可选，机器人身份标识' } },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ identityRef: optionalIdentitySchema }).strict().parse(raw ?? {})
        return textResult(await probeDingtalk(args.identityRef ?? null))
      },
    },
    {
      name: 'list_feishu_chats',
      label: '读取飞书群列表',
      description: '查询已绑定飞书机器人可见的群聊列表（chatId 和群名）。',
      parameters: {
        type: 'object',
        properties: { identityRef: { type: 'string', description: '可选，机器人身份标识' } },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ identityRef: optionalIdentitySchema }).strict().parse(raw ?? {})
        return textResult(await listFeishuChats(args.identityRef ?? null))
      },
    },
    {
      name: 'list_dingtalk_chats',
      label: '读取钉钉群列表',
      description: '查询已绑定钉钉机器人可见的群聊列表。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => textResult(await listDingtalkChats()),
    },
    {
      name: 'list_dingtalk_users',
      label: '读取钉钉成员列表',
      description: '查询已绑定钉钉机器人可见的成员列表（ID 与姓名）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => textResult(await listDingtalkUsers()),
    },
    {
      name: 'get_bootstrap_status',
      label: '读取运行时初始化状态',
      description: '读取最近一次运行时初始化或内置 Node 升级任务的状态与日志摘要。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => textResult({ job: latestBootstrapJob() }),
    },
  ]
}
