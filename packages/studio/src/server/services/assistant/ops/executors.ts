import type { AgentTool } from '@earendil-works/pi-agent-core'
import { z } from 'zod'
import type { AssistantToolTier } from '../../../../shared/assistant.js'
import { HOST, PORT } from '../../../infra/exec.js'
import { listHubConnectionAddresses } from '../../execution-hub/connection-addresses.js'
import type { ExecutionHub } from '../../execution-hub/hub.js'
import { listHubClients } from '../../execution-hub/store.js'
import {
  identitySummary,
  listDingtalkChats,
  listDingtalkUsers,
  listFeishuChats,
  probeDingtalk,
  probeFeishu,
} from '../../identity.js'
import { getAgentRuntimeRegistry, listLocalAgents, previewLocalAgentConfig, runLocalAgentAction } from '../../local-agents/index.js'
import { redactSecrets, truncateText } from '../store.js'
import {
  type StudioWriteOpDef,
  agentIdSchema,
  buildRestartDeps,
  defineOp,
  globalTarget,
  hubIdSchema,
  optionalIdentitySchema,
  requireHub,
  resourceIdSchema,
  sanitizeLocalAgentForRead,
  textResult,
} from './shared.js'

export const EXECUTORS_WRITE_OPS: readonly StudioWriteOpDef[] = [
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
    toolName: 'propose_local_agent_install_or_upgrade',
    op: 'local_agent_install_or_upgrade',
    label: '安装或升级本机智能体 CLI',
    description: '托管安装（install）或升级（upgrade）指定的本机智能体 CLI。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '智能体标识，如 codex、claude-code、gemini 等' },
        action: { type: 'string', enum: ['install', 'upgrade'], description: 'install 安装或 upgrade 升级' },
        restartIdle: { type: 'boolean', description: '可选，是否自动重启空闲中的受影响项目（默认 true）' },
        reason: { type: 'string', description: '操作原因' },
      },
      required: ['id', 'action', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      id: agentIdSchema,
      action: z.enum(['install', 'upgrade']),
      restartIdle: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '智能体 CLI', value: args.id },
      { key: '动作', value: args.action === 'install' ? '托管安装' : '升级到最新版' },
      { key: '重启空闲项目', value: args.restartIdle === false ? '否' : '是（默认）' },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const action = payload.action === 'upgrade' ? 'upgrade' : 'install'
      const restartIdle = payload.restartIdle !== false
      const res = await runLocalAgentAction(action, String(payload.id), {
        checkUpdate: true,
        restartIdle,
        restartDeps: buildRestartDeps(restartIdle),
      })
      return { ok: Boolean(res.ok), message: res.message }
    },
  }),

  defineOp({
    toolName: 'propose_configure_local_agent',
    op: 'local_agent_configure',
    label: '配置本机智能体模型来源',
    description: '修改指定本机智能体 CLI 的模型来源（跟随 CLI 登录态或绑定全局模型提供商）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '智能体标识' },
        modelSource: { type: 'string', enum: ['cli', 'provider'], description: 'cli 沿用原生登录，provider 使用全局提供商' },
        providerName: { type: 'string', description: '可选，modelSource 为 provider 时的提供商标识' },
        model: { type: 'string', description: '可选，默认模型 ID' },
        catalogModels: { type: 'array', items: { type: 'string' }, description: '可选，模型目录列表' },
        restartIdle: { type: 'boolean', description: '可选，是否自动重启空闲中的受影响项目（默认 true）' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['id', 'modelSource', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      id: agentIdSchema,
      modelSource: z.enum(['cli', 'provider']),
      providerName: z.string().trim().max(80).nullable().optional(),
      model: z.string().trim().max(160).nullable().optional(),
      catalogModels: z.array(z.string().trim().min(1).max(160)).max(50).nullable().optional(),
      restartIdle: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '智能体 CLI', value: args.id },
      {
        key: '模型来源',
        value: args.modelSource === 'provider'
          ? `全局提供商：${args.providerName || '未指定'}${args.model ? ` / ${args.model}` : ''}`
          : '沿用 CLI 原生登录态',
      },
      { key: '重启空闲项目', value: args.restartIdle === false ? '否' : '是（默认）' },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const restartIdle = payload.restartIdle !== false
      const res = await runLocalAgentAction('configure', String(payload.id), {
        restartIdle,
        restartDeps: buildRestartDeps(restartIdle),
        configInput: {
          modelSource: payload.modelSource === 'provider' ? 'provider' : 'cli',
          providerName: typeof payload.providerName === 'string' ? payload.providerName : null,
          model: typeof payload.model === 'string' ? payload.model : null,
          catalogModels: Array.isArray(payload.catalogModels) ? payload.catalogModels.map(String) : null,
          restartIdle,
        },
      })
      return { ok: Boolean(res.ok), message: res.message }
    },
  }),

  defineOp({
    toolName: 'propose_uninstall_local_agent',
    op: 'local_agent_uninstall',
    label: '卸载本机智能体 CLI',
    destructive: true,
    description: '卸载 Studio 托管安装的指定本机智能体 CLI（不影响系统自行安装的全局 CLI）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '智能体标识' },
        restartIdle: { type: 'boolean', description: '可选，是否自动重启空闲中的受影响项目（默认 true）' },
        reason: { type: 'string', description: '卸载原因' },
      },
      required: ['id', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      id: agentIdSchema,
      restartIdle: z.boolean().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '智能体 CLI', value: args.id },
      { key: '影响范围', value: '仅卸载 Studio 托管安装版本' },
    ],
    toPayload: (args) => ({ ...args }),
    execute: async (payload) => {
      const restartIdle = payload.restartIdle !== false
      const res = await runLocalAgentAction('uninstall', String(payload.id), {
        restartIdle,
        restartDeps: buildRestartDeps(restartIdle),
      })
      return { ok: Boolean(res.ok), message: res.message }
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
]

export const EXECUTORS_READ_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = {
  list_hub_clients: { tier: 'read', label: '读取 Hub 客户端与接入地址' },
  check_hub_node_update: { tier: 'read', label: '检查远程节点更新' },
  list_local_agents: { tier: 'read', label: '读取本机智能体 CLI' },
  preview_local_agent_config: { tier: 'read', label: '预览智能体配置变更' },
  get_local_agent_execution_defaults: { tier: 'read', label: '读取智能体默认执行参数' },
  probe_feishu: { tier: 'read', label: '探测飞书机器人连接' },
  probe_dingtalk: { tier: 'read', label: '探测钉钉机器人连接' },
  list_feishu_chats: { tier: 'read', label: '读取飞书群列表' },
  list_dingtalk_chats: { tier: 'read', label: '读取钉钉群列表' },
  list_dingtalk_users: { tier: 'read', label: '读取钉钉成员列表' },
  list_identities_summary: { tier: 'read', label: '读取机器人身份摘要' },
}

export function buildExecutorsReadTools(hub?: ExecutionHub | null): AgentTool<any>[] {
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
      name: 'list_local_agents',
      label: '读取本机智能体 CLI',
      description: '列出本机已支持的智能体 CLI 安装状态、版本、更新与登录/模型配置摘要（不包含环境变量密钥值）。',
      parameters: {
        type: 'object',
        properties: {
          checkUpdates: { type: 'boolean', description: '可选，是否联网检查 npm 最新版本（默认 false）' },
        },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ checkUpdates: z.boolean().optional() }).strict().parse(raw ?? {})
        const res = await listLocalAgents({ checkUpdates: Boolean(args.checkUpdates) })
        return textResult({
          runtime: res.runtime ?? null,
          checkedAt: res.checkedAt,
          availableProviders: res.availableProviders.map((p) => p.name),
          agents: res.agents.map(sanitizeLocalAgentForRead),
        })
      },
    },
    {
      name: 'preview_local_agent_config',
      label: '预览智能体配置变更',
      description: '预览修改本机智能体 CLI 模型来源后的预期配置变化（不写入磁盘）。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '智能体标识' },
          modelSource: { type: 'string', enum: ['cli', 'provider'] },
          providerName: { type: 'string', description: '可选，提供商标识' },
          model: { type: 'string', description: '可选，模型 ID' },
          catalogModels: { type: 'array', items: { type: 'string' }, description: '可选，模型列表' },
        },
        required: ['id', 'modelSource'],
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({
          id: agentIdSchema,
          modelSource: z.enum(['cli', 'provider']),
          providerName: z.string().trim().max(80).nullable().optional(),
          model: z.string().trim().max(160).nullable().optional(),
          catalogModels: z.array(z.string().trim().min(1).max(160)).max(50).nullable().optional(),
        }).strict().parse(raw ?? {})
        const res = await previewLocalAgentConfig(args.id, {
          modelSource: args.modelSource,
          providerName: args.providerName ?? null,
          model: args.model ?? null,
          catalogModels: args.catalogModels ?? null,
        })
        return textResult(res)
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
      name: 'list_identities_summary',
      label: '读取机器人身份摘要',
      description: '读取 GitHub / Gitea / 飞书 / 钉钉机器人身份的配置与登录状态摘要（不含任何 token 或 secret）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        return textResult(identitySummary())
      },
    },
  ]
}
