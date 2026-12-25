import type { AgentTool } from '@earendil-works/pi-agent-core'
import { z } from 'zod'
import type { AssistantToolTier } from '../../../../shared/assistant.js'
import {
  HOST,
  PATHS,
  PORT,
  getPanelProxyEnabled,
  getProxyConfig,
  saveProxyConfig,
  setPanelProxyEnabled,
  testProxyConnection,
} from '../../../infra/exec.js'
import { latestBootstrapJob, startBootstrapJob } from '../../bootstrap.js'
import { describeForwardSettings, readForwardSettings, saveForwardSettings } from '../../port-forward-settings.js'
import { platformInfo, pruneArchive } from '../../profile.js'
import { describeServerSettings, readServerSettings, saveServerSettings } from '../../server-settings.js'
import { checkStudioUpdates, checkUpdates, saveUpdateConfig } from '../../updates.js'
import {
  readStudioUpdateStatus,
  requestStudioRestart,
  retryStudioRestore,
  startStudioUpdate,
} from '../../updates/studio/service.js'
import {
  type StudioWriteOpDef,
  defineOp,
  globalTarget,
  proxyUrlSchema,
  redactProxyUrl,
  runWithoutSelfMutation,
  textResult,
} from './shared.js'

export const SYSTEM_WRITE_OPS: readonly StudioWriteOpDef[] = [
  defineOp({
    toolName: 'propose_save_proxy_settings',
    op: 'proxy_save',
    label: '保存全局代理设置',
    description: '设置或清空 Studio 出站 HTTP/HTTPS/SOCKS5 代理及 NO_PROXY（代理 URL 中若含账密会自动脱敏展示并在执行后擦除）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '代理地址（留空表示禁用代理），如 http://127.0.0.1:7890' },
        noProxy: { type: 'string', description: '可选，绕过代理的地址列表，默认 127.0.0.1,localhost' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    schema: z.object({
      url: proxyUrlSchema.optional(),
      noProxy: z.string().trim().max(400).optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '代理地址', value: args.url ? redactProxyUrl(args.url) : '（禁用代理）' },
      { key: '绕过列表', value: args.noProxy || '127.0.0.1,localhost' },
    ],
    toPayload: (args) => ({ url: args.url ?? '', noProxy: args.noProxy ?? '' }),
    execute: async (payload) => {
      const saved = saveProxyConfig({
        url: typeof payload.url === 'string' ? payload.url : '',
        noProxy: typeof payload.noProxy === 'string' ? payload.noProxy : '',
      })
      return {
        ok: true,
        message: saved.effective
          ? `已保存全局代理设置：${redactProxyUrl(saved.effective)}。`
          : '已清空全局代理设置（当前为直连）。',
      }
    },
  }),

  defineOp({
    toolName: 'propose_set_panel_proxy',
    op: 'panel_proxy_set',
    label: '切换面板反向代理',
    description: '开启或关闭 Studio 内置的 `/panel/<project>/` 项目面板反向代理开关。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true 开启，false 关闭' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['enabled', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      enabled: z.boolean(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '面板反向代理', value: args.enabled ? '开启' : '关闭' }],
    toPayload: (args) => ({ enabled: args.enabled }),
    execute: async (payload) => {
      const enabled = setPanelProxyEnabled(Boolean(payload.enabled))
      return { ok: true, message: `已${enabled ? '开启' : '关闭'}面板反向代理。` }
    },
  }),

  defineOp({
    toolName: 'propose_save_server_settings',
    op: 'server_settings_save',
    label: '保存管理台监听配置',
    description: '修改 Studio 管理台的监听地址与端口（保存后需手动重启 Studio 服务端生效）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: '监听 IP 或主机名，如 127.0.0.1 或 0.0.0.0' },
        port: { type: 'number', description: '监听端口（1024-65535）' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['host', 'port', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      host: z.string().trim().min(1).max(253),
      port: z.number().int().min(1024).max(65535),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '监听地址', value: `${args.host}:${args.port}` },
      { key: '生效方式', value: '保存后需重启 Studio 服务端' },
    ],
    toPayload: (args) => ({ host: args.host, port: args.port }),
    execute: async (payload) => {
      const res = saveServerSettings(PATHS.configDir, {
        host: String(payload.host),
        port: Number(payload.port),
      })
      return {
        ok: true,
        message: `已保存管理台监听配置（${res.saved?.host}:${res.saved?.port}），请重启 Studio 服务端后生效。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_set_port_forward',
    op: 'port_forward_set',
    label: '保存端口转发配置',
    description: '更新 Studio 的 WSL 端口转发配置（保存后需重启 Studio 生效）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: '是否启用' },
        listenHost: { type: 'string', description: '监听网卡 IP（关闭时可为空）' },
        targetHost: { type: 'string', description: '目标 IP，通常为 127.0.0.1' },
        startPort: { type: 'number', description: '起始端口' },
        endPort: { type: 'number', description: '结束端口' },
        reason: { type: 'string', description: '变更原因' },
      },
      required: ['enabled', 'listenHost', 'targetHost', 'startPort', 'endPort', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      enabled: z.boolean(),
      listenHost: z.string().trim().max(80),
      targetHost: z.string().trim().min(1).max(80),
      startPort: z.number().int().min(1).max(65535),
      endPort: z.number().int().min(1).max(65535),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '状态', value: args.enabled ? '启用' : '关闭' },
      { key: '转发规则', value: `${args.listenHost || '(未选)'}:${args.startPort}-${args.endPort} → ${args.targetHost}` },
    ],
    toPayload: (args) => ({
      enabled: args.enabled,
      listenHost: args.listenHost,
      targetHost: args.targetHost,
      startPort: args.startPort,
      endPort: args.endPort,
    }),
    execute: async (payload) => {
      saveForwardSettings(PATHS.configDir, {
        enabled: Boolean(payload.enabled),
        listenHost: String(payload.listenHost ?? ''),
        targetHost: String(payload.targetHost ?? '127.0.0.1'),
        startPort: Number(payload.startPort),
        endPort: Number(payload.endPort),
      })
      return {
        ok: true,
        message: '已保存端口转发配置（重启 Studio 服务端后生效）。',
      }
    },
  }),

  defineOp({
    toolName: 'propose_prune_archive',
    op: 'archive_prune',
    label: '清理过期归档',
    destructive: true,
    description: '永久删除归档目录中超过指定天数的已移除项目快照（最小 1 天）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '保留最近多少天的归档（1-365，默认 7）' },
        reason: { type: 'string', description: '清理原因' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    schema: z.object({
      days: z.number().int().min(1).max(365).default(7),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '清理规则', value: `永久删除 ${args.days} 天前的归档快照` }],
    toPayload: (args) => ({ days: args.days }),
    execute: async (payload) => {
      const res = await pruneArchive(Number(payload.days ?? 7))
      return { ok: true, message: `已清理 ${res.removed} 个超过 ${res.days} 天的归档目录，保留 ${res.kept} 个。` }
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

  defineOp({
    toolName: 'propose_start_studio_update',
    op: 'studio_update_start',
    label: '启动 Studio 版本升级',
    destructive: true,
    description: '触发 Studio 正式 Release 升级（可选升级前自动暂停运行中项目并在重启后自动恢复）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: '可选，目标 Release 标签（留空使用最新检查到的版本）' },
        stopAndRestore: { type: 'boolean', description: '可选，是否暂停运行中项目并在升级后自动恢复（默认 true）' },
        reason: { type: 'string', description: '升级原因' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    schema: z.object({
      tag: z.string().trim().max(80).optional(),
      stopAndRestore: z.boolean().default(true),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => {
      const status = readStudioUpdateStatus()
      return [
        { key: '版本变更', value: `${status.currentVersion} → ${args.tag || '最新正式版'}` },
        { key: '项目恢复', value: args.stopAndRestore ? '自动暂停并在升级后恢复' : '不自动暂停/恢复项目' },
      ]
    },
    toPayload: (args) => ({
      ...(args.tag ? { tag: args.tag } : {}),
      stopAndRestore: args.stopAndRestore,
    }),
    execute: async (payload) => {
      const job = runWithoutSelfMutation(() => startStudioUpdate(
        typeof payload.tag === 'string' && payload.tag ? payload.tag : undefined,
        { stopAndRestore: payload.stopAndRestore !== false },
      ))
      return {
        ok: true,
        message: `已启动 Studio 升级任务（${job.from} → ${job.to}，任务 ID：${job.id}），可调用 get_studio_update_status 查询进度。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_save_update_config',
    op: 'studio_update_config_save',
    label: '修改 Studio 更新源仓库',
    description: '修改检查 Studio 正式 Release 的 GitHub 仓库地址（owner/repo），留空恢复默认。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        studioRepo: { type: 'string', description: 'GitHub 仓库（owner/repo），留空或传空字符串恢复默认' },
        reason: { type: 'string', description: '修改原因' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    schema: z.object({
      studioRepo: z.string().trim().max(160).nullable().optional(),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [{ key: '更新源仓库', value: args.studioRepo || '（恢复默认仓库）' }],
    toPayload: (args) => ({ studioRepo: args.studioRepo || null }),
    execute: async (payload) => {
      const saved = saveUpdateConfig({
        studioRepo: typeof payload.studioRepo === 'string' && payload.studioRepo ? payload.studioRepo : null,
      })
      return {
        ok: true,
        message: saved.studioRepo
          ? `已将 Studio 更新源仓库设为「${saved.studioRepo}」。`
          : '已恢复 Studio 默认更新源仓库。',
      }
    },
  }),

  defineOp({
    toolName: 'propose_apply_studio_update_restart',
    op: 'studio_update_restart',
    label: '重启应用就绪的 Studio 更新',
    destructive: true,
    description: '当更新任务已进入 ready 状态且由 supervisor 托管启动时，触发切换并重启 Studio HTTP 子进程（会短暂断开网页与助手连接，随后自动恢复）。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '处于 ready 状态的更新任务 ID' },
        reason: { type: 'string', description: '重启原因' },
      },
      required: ['jobId', 'reason'],
      additionalProperties: false,
    },
    schema: z.object({
      jobId: z.string().trim().regex(/^[A-Za-z0-9-]{8,64}$/, '更新任务 ID 非法'),
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: (args) => [
      { key: '更新任务 ID', value: args.jobId },
      { key: '影响说明', value: '短暂重启管理台 HTTP 进程，期间当前会话连接会断开' },
    ],
    toPayload: (args) => ({ jobId: args.jobId }),
    execute: async (payload) => {
      const jobId = String(payload.jobId)
      runWithoutSelfMutation(() => requestStudioRestart(jobId))
      return {
        ok: true,
        message: `已向启动器提交重启切换请求（任务 ID：${jobId}），页面将在几秒内短暂断开并自动重连。`,
      }
    },
  }),

  defineOp({
    toolName: 'propose_retry_studio_restore',
    op: 'studio_restore_retry',
    label: '重试恢复升级前项目',
    description: '对 Studio 升级后未能自动启动的项目重试恢复。必须经用户审批确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: '重试原因' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    schema: z.object({
      reason: z.string().trim().min(1).max(240),
    }).strict(),
    buildTarget: globalTarget,
    summarize: () => [{ key: '动作', value: '重试恢复上次 Studio 升级中断的项目' }],
    toPayload: () => ({}),
    execute: async () => {
      const job = retryStudioRestore()
      return {
        ok: true,
        message: `已触发项目恢复重试（任务 ID：${job.id}，状态：${job.restoreState ?? 'restoring'}）。`,
      }
    },
  }),
]

export const SYSTEM_READ_TOOL_META: Record<string, { tier: AssistantToolTier; label: string }> = {
  list_platform_info: { tier: 'read', label: '读取运行平台信息' },
  get_proxy_settings: { tier: 'read', label: '读取全局代理设置' },
  test_proxy_connection: { tier: 'read', label: '测试当前代理连通性' },
  get_server_settings: { tier: 'read', label: '读取管理台监听配置' },
  get_port_forward_settings: { tier: 'read', label: '读取端口转发配置' },
  get_bootstrap_status: { tier: 'read', label: '读取运行时初始化状态' },
  get_studio_update_status: { tier: 'read', label: '读取 Studio 升级状态' },
  get_updates_overview: { tier: 'read', label: '读取更新与内置运行时信息' },
  check_studio_updates: { tier: 'read', label: '检查 Studio 版本更新' },
}

export function buildSystemReadTools(): AgentTool<any>[] {
  return [
    {
      name: 'list_platform_info',
      label: '读取运行平台信息',
      description: '查看当前宿主机平台、WSL 桥接状态以及内置 node / dsh / pnpm / gh / lark-cli 是否就绪。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        return textResult(await platformInfo())
      },
    },
    {
      name: 'get_proxy_settings',
      label: '读取全局代理设置',
      description: '读取 Studio 当前保存的出站代理和面板反向代理开关状态（代理账密自动脱敏）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const proxy = getProxyConfig()
        return textResult({
          url: proxy.url ? redactProxyUrl(proxy.url) : '',
          effective: proxy.effective ? redactProxyUrl(proxy.effective) : null,
          noProxy: proxy.noProxy,
          source: proxy.source,
          panelProxyEnabled: getPanelProxyEnabled(),
        })
      },
    },
    {
      name: 'test_proxy_connection',
      label: '测试当前代理连通性',
      description: '使用当前已保存的代理配置探测 GitHub 连通性与延迟（不接受自定义探测地址）。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const res = await testProxyConnection()
        return textResult({
          ...res,
          proxy: res.proxy ? redactProxyUrl(res.proxy) : null,
        })
      },
    },
    {
      name: 'get_server_settings',
      label: '读取管理台监听配置',
      description: '读取 Studio 管理台当前生效的监听地址/端口以及已保存但待重启生效的配置。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const settings = readServerSettings(PATHS.configDir)
        return textResult(describeServerSettings(
          { host: HOST, port: PORT },
          settings,
          '',
          process.env.SUPERAGENT_MANAGER_LISTEN_OVERRIDES,
        ))
      },
    },
    {
      name: 'get_port_forward_settings',
      label: '读取端口转发配置',
      description: '读取 Studio 的 WSL 端口转发配置及生效状态。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const saved = readForwardSettings(PATHS.configDir)
        return textResult(describeForwardSettings(saved, null))
      },
    },
    {
      name: 'get_bootstrap_status',
      label: '读取运行时初始化状态',
      description: '读取最近一次运行时初始化或内置 Node 升级任务的状态与日志摘要。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => textResult({ job: latestBootstrapJob() }),
    },
    {
      name: 'get_studio_update_status',
      label: '读取 Studio 升级状态',
      description: '读取 Studio 当前版本、安装方式以及是否存在进行中或待恢复的升级任务。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        return textResult(readStudioUpdateStatus())
      },
    },
    {
      name: 'get_updates_overview',
      label: '读取更新与内置运行时信息',
      description: '同时读取 Studio 正式 Release 更新信息以及随包 dsh-superagent 运行时清单、commit、DSH 版本兼容性。',
      parameters: {
        type: 'object',
        properties: {
          fresh: { type: 'boolean', description: '可选，是否跳过缓存重新检查' },
        },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ fresh: z.boolean().optional() }).strict().parse(raw ?? {})
        return textResult(await checkUpdates(Boolean(args.fresh)))
      },
    },
    {
      name: 'check_studio_updates',
      label: '检查 Studio 版本更新',
      description: '检查 SuperAgent Studio 是否有新的正式 Release 及更新日志。',
      parameters: {
        type: 'object',
        properties: {
          fresh: { type: 'boolean', description: '可选，是否跳过缓存重新检查' },
        },
        additionalProperties: false,
      },
      execute: async (_id, raw) => {
        const args = z.object({ fresh: z.boolean().optional() }).strict().parse(raw ?? {})
        return textResult(await checkStudioUpdates(Boolean(args.fresh)))
      },
    },
  ]
}
