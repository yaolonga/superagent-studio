import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createStudioHttpClient, resolveStudioClientConfig, StudioClientError, type ResolveStudioClientOptions } from '../client/studio-client.js'
import { handleMcpMessage, proxyMcpMessageToRemote, runMcpStdioLoop } from '../mcp/protocol.js'
import { buildStudioMcpTools, type McpToolBackend } from '../mcp/tools.js'
import { parseIntegrationScope, type IntegrationScope } from '../services/integration-tokens.js'
import { locateStudioPackage } from '../services/updates/studio/context.js'

function readLocalCliVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(locateStudioPackage(), 'package.json'), 'utf8'))
    return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

export interface IntegrationCliOptions {
  command: 'status' | 'doctor' | 'dispatch' | 'executor' | 'storage' | 'approval' | 'token' | 'scaffold' | 'mcp'
  subAction?: string
  targetId?: string
  projectId?: string
  dispatchId?: string
  conversationId?: string
  title?: string
  text?: string
  label?: string
  mcpScope?: IntegrationScope
  allowWrite?: boolean
  all?: boolean
  json?: boolean
  url?: string
  token?: string
  host?: string
  port?: string
}

function clientOpts(options: IntegrationCliOptions): ResolveStudioClientOptions {
  return {
    url: options.url,
    token: options.token,
    host: options.host,
    port: options.port,
  }
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function createHttpMcpBackend(client: ReturnType<typeof createStudioHttpClient>): McpToolBackend {
  return {
    getStatus: () => client.status(),
    listProjects: async () => {
      const ov = await client.overview()
      return {
        projects: (ov?.profiles ?? []).map((profile: any) => ({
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
    getProject: (projectId) => client.projectDetail(projectId),
    getProjectTickets: (projectId, state, limit) => client.projectTickets(projectId, state, limit),
    getProjectThreads: (projectId, filter, limit) => client.projectThreads(projectId, filter, limit),
    getProjectLogs: (projectId, lines, file) => client.projectLogs(projectId, lines, file),
    listDispatches: (filter) => client.listDispatches(filter),
    listExecutors: () => client.listExecutors(),
    getStorage: () => client.storageOverview(),
    runDoctor: (projectId) => client.doctor(projectId),
    listApprovals: () => client.listApprovals(),
    listOperations: (filter) => client.listOperations(filter),
    listScaffolds: () => client.listScaffolds(),
    dispatchTask: (input) => client.sendDispatch(input),
    proposeOperation: (input) => client.proposeOperation(input),
    projectLifecycle: (projectId, action) => client.projectAction(projectId, action),
    ticketAction: (projectId, ticketId, action) => client.ticketAction(projectId, ticketId, action),
    scanStorage: () => client.storageScan(),
  }
}

function formatBytes(bytes?: number | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '-'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx += 1
  }
  return `${value.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`
}

export async function runIntegrationCliCommand(options: IntegrationCliOptions): Promise<number> {
  try {
    if (options.command === 'mcp') {
      return await runMcpStdioCommand(options)
    }

    const client = createStudioHttpClient(resolveStudioClientConfig(clientOpts(options)))
    const asJson = Boolean(options.json)

    if (options.command === 'status') {
      const status = await client.status()
      if (asJson) {
        printJson(status)
        return 0
      }
      process.stdout.write(
        `Studio v${status.version}  (${client.baseUrl})\n` +
        `监听地址: ${status.listen}\n` +
        `项目在线: ${status.projectsOnline} / ${status.projectsTotal}\n` +
        `Hub 节点: ${status.hubNodesConnected} 在线（${status.hubClientsTotal} 个接入凭证）\n` +
        `端口转发: ${status.portForwardActivePorts} 个端口活跃\n` +
        `待审批单: ${status.pendingApprovals}\n` +
        `MCP 令牌: ${status.activeMcpTokens} 个有效\n` +
        `更新状态: ${status.updateInProgress ? '更新中' : '空闲'}\n`,
      )
      return 0
    }

    if (options.command === 'doctor') {
      const result = await client.doctor(options.projectId)
      if (asJson) {
        printJson(result)
        return 0
      }
      const checks: any[] = Array.isArray(result?.checks) ? result.checks : []
      if (!checks.length) {
        printJson(result)
        return 0
      }
      for (const check of checks) {
        const badge = check.ok ? '[OK]' : check.severity === 'warn' ? '[WARN]' : '[FAIL]'
        process.stdout.write(`${badge} ${check.title || check.id}${check.detail ? ` — ${check.detail}` : ''}\n`)
      }
      return checks.some((item) => !item.ok && item.severity !== 'warn') ? 1 : 0
    }

    if (options.command === 'dispatch') {
      const sub = options.subAction ?? 'list'
      if (sub === 'list') {
        const data = await client.listDispatches({
          projectId: options.projectId,
          conversationId: options.conversationId,
        })
        if (asJson) {
          printJson(data)
          return 0
        }
        const items: any[] = data?.dispatches ?? []
        if (!items.length) {
          process.stdout.write('暂无任务交接记录。\n')
          return 0
        }
        process.stdout.write('DISPATCH_ID              PROJECT                 STATUS         TITLE\n')
        for (const item of items) {
          process.stdout.write(
            `${String(item.dispatchId ?? '').padEnd(25)}${String(item.projectId ?? '').padEnd(24)}${String(item.status ?? '').padEnd(15)}${String(item.title ?? '')}\n`,
          )
        }
        return 0
      }
      if (sub === 'status') {
        if (!options.targetId) throw new StudioClientError('dispatch status 需要交接单 ID', { exitCode: 2 })
        const data = await client.getDispatch(options.targetId)
        if (asJson) {
          printJson(data)
          return 0
        }
        const d = data?.dispatch
        process.stdout.write(
          `交接单: ${d?.dispatchId}\n项目: ${d?.projectId}\n状态: ${d?.status}\n标题: ${d?.title}\n` +
          (d?.ticketId ? `工单: ${d.ticketId}\n` : '') +
          (d?.error ? `错误: ${d.error}\n` : ''),
        )
        return 0
      }
      if (sub === 'send') {
        if (!options.projectId || !options.title || !options.text) {
          throw new StudioClientError('dispatch send 需要 --project、--title 和 --text', { exitCode: 2 })
        }
        const data = await client.sendDispatch({
          projectId: options.projectId,
          title: options.title,
          text: options.text,
          conversationId: options.conversationId,
        })
        if (asJson) {
          printJson(data)
          return data?.ok ? 0 : 1
        }
        process.stdout.write(`${data?.message ?? (data?.ok ? '已派发' : '派发失败')}\n`)
        return data?.ok ? 0 : 1
      }
      if (sub === 'followup') {
        if (!options.projectId || !options.dispatchId || !options.text) {
          throw new StudioClientError('dispatch followup 需要 --project、--dispatch 和 --text', { exitCode: 2 })
        }
        const data = await client.sendDispatch({
          projectId: options.projectId,
          followupOf: options.dispatchId,
          title: options.title ?? `追问 ${options.dispatchId}`,
          text: options.text,
          conversationId: options.conversationId,
        })
        if (asJson) {
          printJson(data)
          return data?.ok ? 0 : 1
        }
        process.stdout.write(`${data?.message ?? (data?.ok ? '已追问' : '追问失败')}\n`)
        return data?.ok ? 0 : 1
      }
      throw new StudioClientError(`未知 dispatch 子命令：${sub}`, { exitCode: 2 })
    }

    if (options.command === 'executor') {
      const data = await client.listExecutors()
      if (asJson) {
        printJson(data)
        return 0
      }
      const clients: any[] = data?.clients ?? []
      if (!clients.length) {
        process.stdout.write('暂无 Execution Hub 接入记录。\n')
        return 0
      }
      process.stdout.write('TYPE        STATUS   NAME                         NODES / PROJECTS\n')
      for (const item of clients) {
        const type = String(item.type ?? '-').padEnd(12)
        const state = (item.connected ? 'online' : 'offline').padEnd(9)
        const name = String(item.name ?? item.id ?? '-').padEnd(29)
        const extra = item.type === 'superagent' && Array.isArray(item.projects) && item.projects.length
          ? item.projects.map((p: any) => `${p.name || p.profileId} (${(p.nodeIds ?? []).join(',')})`).join('; ')
          : (item.nodeIds ?? []).join(', ') || '-'
        process.stdout.write(`${type}${state}${name}${extra}\n`)
      }
      return 0
    }

    if (options.command === 'storage') {
      const sub = options.subAction ?? 'status'
      const data = sub === 'scan' ? await client.storageScan() : await client.storageOverview()
      if (asJson) {
        printJson(data)
        return 0
      }
      const hosts: any[] = data?.hosts ?? []
      process.stdout.write(`扫描时间: ${data?.scannedAt ?? '尚未扫描'}${data?.scanning ? '（扫描中…）' : ''}\n`)
      for (const host of hosts) {
        const disk = host.disk
          ? `${formatBytes(host.disk.usedBytes)} / ${formatBytes(host.disk.totalBytes)}`
          : '磁盘信息不可用'
        process.stdout.write(`\n[${host.kind === 'host' ? '主机' : '远程'}] ${host.label ?? host.id} — ${disk}\n`)
        for (const project of host.projects ?? []) {
          process.stdout.write(`  - ${project.name ?? project.projectId}: ${formatBytes(project.totalBytes)}\n`)
        }
        if (host.error) process.stdout.write(`  ! ${host.error}\n`)
      }
      return 0
    }

    if (options.command === 'approval') {
      const data = await client.listApprovals()
      if (asJson) {
        printJson(data)
        return 0
      }
      const items: any[] = data?.approvals ?? []
      if (!items.length) {
        process.stdout.write('当前没有待审批单。\n')
        return 0
      }
      for (const item of items) {
        process.stdout.write(
          `[${item.id}] ${item.destructive ? '(高危) ' : ''}${item.action} -> ${item.projectName || item.projectId}  原因: ${item.reason}\n`,
        )
      }
      return 0
    }

    if (options.command === 'scaffold') {
      const sub = options.subAction ?? 'list'
      if (sub === 'list') {
        const data = await client.listScaffolds()
        if (asJson) {
          printJson(data)
          return 0
        }
        const items: any[] = data?.scaffolds ?? []
        if (!items.length) {
          process.stdout.write('暂无开发模板。\n')
          return 0
        }
        process.stdout.write('ID                       SOURCE    FILES   NAME\n')
        for (const item of items) {
          process.stdout.write(
            `${String(item.id).padEnd(25)}${String(item.source?.kind ?? '-').padEnd(10)}${String(item.fileCount ?? 0).padEnd(8)}${String(item.name)}\n`,
          )
        }
        return 0
      }
      if (!options.targetId) throw new StudioClientError(`scaffold ${sub} 需要模板 ID`, { exitCode: 2 })
      if (sub === 'show') {
        const data = await client.getScaffold(options.targetId)
        printJson(data)
        return 0
      }
      if (sub === 'check-tools') {
        const data = await client.checkScaffoldTools(options.targetId)
        if (asJson) {
          printJson(data)
          return 0
        }
        const tools: any[] = data?.tools ?? []
        for (const tool of tools) {
          process.stdout.write(`${tool.available ? '[OK]' : '[MISS]'} ${tool.tool} ${tool.version || tool.error || ''}\n`)
        }
        return tools.some((t) => !t.available) ? 1 : 0
      }
      if (sub === 'preview') {
        printJson(await client.previewScaffold(options.targetId))
        return 0
      }
      throw new StudioClientError(`未知 scaffold 子命令：${sub}（可选 list、show、check-tools、preview）`, { exitCode: 2 })
    }

    if (options.command === 'token') {
      const sub = options.subAction ?? 'list'
      if (sub === 'list') {
        const data = await client.listTokens(Boolean(options.all))
        if (asJson) {
          printJson(data)
          return 0
        }
        const items: any[] = data?.tokens ?? []
        if (!items.length) {
          process.stdout.write('暂无 MCP 令牌。使用 superagent-studio token create --label <名称> --scope read|dispatch|ops 创建。\n')
          return 0
        }
        process.stdout.write('ID                SCOPE     STATUS   PREFIX         LABEL\n')
        for (const item of items) {
          process.stdout.write(
            `${String(item.id).padEnd(18)}${String(item.scope).padEnd(10)}${(item.active ? 'active' : 'revoked').padEnd(9)}${String(item.prefix).padEnd(15)}${String(item.label)}\n`,
          )
        }
        return 0
      }
      if (sub === 'create') {
        if (!options.label) throw new StudioClientError('token create 需要 --label <名称>', { exitCode: 2 })
        const scope = parseIntegrationScope(options.mcpScope, 'read')
        const data = await client.createToken(options.label, scope)
        if (asJson) {
          printJson(data)
          return 0
        }
        process.stdout.write(
          `已创建 MCP 令牌（仅此一次显示明文，请妥善保存）：\n` +
          `ID: ${data.record.id}\n` +
          `名称: ${data.record.label}\n` +
          `权限: ${data.record.scope}\n` +
          `Token: ${data.token}\n` +
          `远程 MCP 地址: ${client.baseUrl}/mcp\n`,
        )
        return 0
      }
      if (sub === 'revoke') {
        if (!options.targetId) throw new StudioClientError('token revoke 需要令牌 ID', { exitCode: 2 })
        const data = await client.revokeToken(options.targetId)
        if (asJson) {
          printJson(data)
          return 0
        }
        process.stdout.write(`已吊销令牌 ${data.token.id}（${data.token.label}）\n`)
        return 0
      }
      throw new StudioClientError(`未知 token 子命令：${sub}`, { exitCode: 2 })
    }

    throw new StudioClientError(`不支持的命令：${options.command}`, { exitCode: 2 })
  } catch (error) {
    if (error instanceof StudioClientError) {
      process.stderr.write(`${error.message}\n`)
      return error.exitCode
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

async function runMcpStdioCommand(options: IntegrationCliOptions): Promise<number> {
  const explicitUrl = options.url?.trim() || process.env.SUPERAGENT_STUDIO_URL?.trim()
  const explicitToken = options.token?.trim() || process.env.SUPERAGENT_STUDIO_TOKEN?.trim()

  // 显式指定远程 URL 时，直接将 stdio JSON-RPC 代理到远程 Studio 的 POST /mcp 端点。
  if (explicitUrl) {
    if (!explicitToken) {
      process.stderr.write('远程 MCP 模式需要通过 --token 或 SUPERAGENT_STUDIO_TOKEN 提供 scoped Bearer 令牌。\n')
      return 3
    }
    const base = explicitUrl.replace(/\/+$/, '')
    const mcpUrl = base.endsWith('/mcp') ? base : `${base}/mcp`
    await runMcpStdioLoop((message) => proxyMcpMessageToRemote(message, { mcpUrl, token: explicitToken }))
    return 0
  }

  const scope: IntegrationScope = options.allowWrite
    ? 'ops'
    : (options.mcpScope ?? 'dispatch')
  const config = resolveStudioClientConfig(clientOpts(options))
  const client = createStudioHttpClient(config)
  const backend = createHttpMcpBackend(client)
  const tools = buildStudioMcpTools(backend)
  const version = readLocalCliVersion()

  await runMcpStdioLoop((message) => handleMcpMessage(message, {
    meta: { name: 'superagent-studio-mcp', version },
    tools,
    scope,
  }))
  return 0
}
