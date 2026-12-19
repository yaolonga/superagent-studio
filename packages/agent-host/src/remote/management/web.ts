import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { defaultAgentHostUi, isLoopbackUiHost, readAgentHostConfig, readAgentHostGitPolicy, readAgentHostStateDir, resolveConfigPath, validateAgentHostUi, writeAgentHostConfig, type AgentHostUiAddress } from './config.ts'
import type { AgentHostConnectionsStatus } from '../cli.ts'
import { remoteClientUrlKey } from '@superagent-studio/contracts/connection-config'
import { agentHostStatus } from './process-control.ts'
import { discoverAgentHostProviders } from './providers.ts'
import { page } from './ui/page.ts'
import { xtermCss, xtermFitJs, xtermJs } from './ui/xterm-assets.ts'
import { routeLocalAgentConfig } from './agent-config-web.ts'
import { createLocalProviderActions, type LocalProviderActionsDeps } from './local-provider-actions.ts'
import { listAgentHostWorkspaces, pruneCleanRemoteWorkspaces, removeRemoteWorkspaceDirectory } from './workspaces.ts'
import { checkAgentHostUpdate, installAgentHostUpdate, readAgentHostVersion, type AgentHostSelfUpdateResult, type AgentHostUpdateCheckResult } from './self-update.ts'

function localAddresses() {
  const addresses = new Set<string>()
  for (const network of Object.values(networkInterfaces())) {
    for (const entry of network ?? []) {
      if (entry.internal || /^(?:0\.|127\.|169\.254\.|fe[89ab][0-9a-f]:|::1?$)/i.test(entry.address)) continue
      addresses.add(entry.address)
    }
  }
  return [...addresses]
}

export interface ApplyConnectionsResult {
  readonly applied: boolean
  readonly requiresRestart: boolean
  readonly message: string
}

interface WebLifecycle {
  start(): Promise<void>
  restart(): Promise<void>
  stopExecution?(): Promise<void>
  stop(): Promise<void>
  afterStop(): void
  executionError(): string | undefined
  connectionsStatus?(): AgentHostConnectionsStatus | undefined
  applyConnections?(): Promise<ApplyConnectionsResult>
  reconnectServer?(url: string): Promise<boolean>
  refreshProviders?(): Promise<void>
  runningCount?(): number
  checkSelfUpdate?(refresh?: boolean): Promise<AgentHostUpdateCheckResult>
  selfUpdate?(input: { version?: string; registry?: string }): Promise<AgentHostSelfUpdateResult>
  workspaceStateDir?(): string
}

export function startAgentHostWeb(configPathInput: string | undefined, ui: AgentHostUiAddress = defaultAgentHostUi, lifecycle?: WebLifecycle, actionsDeps?: LocalProviderActionsDeps) {
  validateAgentHostUi(ui, true)
  const configPath = resolveConfigPath(configPathInput)
  const probes = new Map<string, ReturnType<typeof discoverAgentHostProviders>>()
  const providerActions = createLocalProviderActions(actionsDeps)
  const isAllowedOrigin = (req: import('node:http').IncomingMessage) => {
    const host = req.headers.host?.toLowerCase()
    const authority = host?.match(/^(\[[^\]]+\]|[^:\s]+)(?::(\d+))?$/)
    const hostname = authority?.[1]?.replace(/^\[|\]$/g, '')
    const loopbackOnly = isLoopbackUiHost(ui.host)
    const allowedHost = !!hostname && (isLoopbackUiHost(hostname) || (!loopbackOnly && isIP(hostname) !== 0))
    const ok = !!authority && allowedHost && Number(authority[2] ?? 80) === req.socket.localPort
      && (!req.headers.origin || req.headers.origin === `http://${host}`)
    return { ok, loopbackOnly }
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const json = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)) }
    try {
      const { ok, loopbackOnly } = isAllowedOrigin(req)
      if (!ok) {
        json(403, { error: loopbackOnly ? '请从 AgentHost 的本机地址打开管理页面。' : '请通过有效的 IP 地址打开 AgentHost 管理页面。' })
        return
      }
      if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page); return }
      if (req.method === 'GET' && url.pathname === '/assets/xterm.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=86400' }); res.end(xtermJs); return }
      if (req.method === 'GET' && url.pathname === '/assets/xterm-addon-fit.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=86400' }); res.end(xtermFitJs); return }
      if (req.method === 'GET' && url.pathname === '/assets/xterm.css') { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'public, max-age=86400' }); res.end(xtermCss); return }
      if (req.method === 'GET' && url.pathname === '/api/config') { json(200, readAgentHostConfig(configPath)); return }
      if (req.method === 'GET' && url.pathname === '/api/addresses') { json(200, localAddresses()); return }
      if (req.method === 'GET' && url.pathname === '/api/self-update') {
        res.setHeader('cache-control', 'no-store')
        const refresh = url.searchParams.get('refresh') === '1'
        const result = lifecycle?.checkSelfUpdate
          ? await lifecycle.checkSelfUpdate(refresh)
          : await checkAgentHostUpdate({ refresh })
        json(200, result)
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/self-update') {
        const body = await readBody(req) as { version?: unknown; registry?: unknown }
        const version = typeof body?.version === 'string' && body.version.trim() ? body.version.trim() : undefined
        const registry = typeof body?.registry === 'string' && body.registry.trim() ? body.registry.trim() : undefined
        const result = lifecycle?.selfUpdate
          ? await lifecycle.selfUpdate({ ...(version ? { version } : {}), ...(registry ? { registry } : {}) })
          : await installAgentHostUpdate({
            currentVersion: readAgentHostVersion(),
            activeCount: lifecycle?.runningCount?.() ?? 0,
            ...(version ? { targetVersion: version } : {}),
            ...(registry ? { registry } : {}),
          })
        json(200, result)
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const connections = lifecycle?.connectionsStatus?.()
        json(200, {
          ...await agentHostStatus(configPath),
          executionError: lifecycle?.executionError(),
          ...(connections ? { connections } : {}),
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/workspaces') {
        const stateDir = lifecycle?.workspaceStateDir?.() ?? readAgentHostStateDir(configPath)
        res.setHeader('cache-control', 'no-store')
        json(200, await listAgentHostWorkspaces(stateDir))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/workspaces/remove') {
        const stateDir = lifecycle?.workspaceStateDir?.() ?? readAgentHostStateDir(configPath)
        const body = await readBody(req) as { directory?: unknown; force?: unknown }
        if (typeof body?.directory !== 'string' || !body.directory.trim()) {
          json(400, { error: '请提供有效的工作区目录路径' })
          return
        }
        const result = await removeRemoteWorkspaceDirectory(stateDir, body.directory, { force: body.force === true })
        if (!result.removed && result.reason !== 'not-found') {
          const status = result.reason === 'dirty' || result.reason === 'active' ? 409 : 400
          json(status, { error: result.message || '清理工作区失败', reason: result.reason })
          return
        }
        json(200, { ok: true, ...result })
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/workspaces/prune') {
        const stateDir = lifecycle?.workspaceStateDir?.() ?? readAgentHostStateDir(configPath)
        const result = await pruneCleanRemoteWorkspaces(stateDir)
        json(200, { ok: true, ...result })
        return
      }
      if (await routeLocalAgentConfig(req, res, url.pathname, configPath, json)) return
      if (await providerActions.route(
        req,
        res,
        url.pathname,
        configPath,
        json,
        () => lifecycle?.workspaceStateDir?.() ?? readAgentHostStateDir(configPath),
        async () => {
          probes.clear()
          await lifecycle?.refreshProviders?.()
        },
      )) return
      if (req.method === 'GET' && url.pathname === '/api/providers') {
        const stateDir = lifecycle?.workspaceStateDir?.() ?? readAgentHostStateDir(configPath)
        const policy = readAgentHostGitPolicy(configPath)
        const key = JSON.stringify([stateDir, policy])
        const pending = probes.get(key) ?? discoverAgentHostProviders(stateDir, policy).finally(() => probes.delete(key))
        probes.set(key, pending)
        const { providers, gitStatus } = await pending
        res.setHeader('cache-control', 'no-store')
        json(200, { providers, gitStatus })
        return
      }
      if (req.method === 'PUT' && url.pathname === '/api/config') {
        const body = await readBody(req)
        json(200, { config: writeAgentHostConfig(body, configPath) }); return
      }
      if (req.method === 'POST' && lifecycle) {
        if (url.pathname === '/api/start') {
          await lifecycle.start()
          json(200, { ok: true, message: '执行器已启动' })
          return
        }
        if (url.pathname === '/api/restart') {
          await lifecycle.restart()
          json(200, { ok: true, message: '执行器已重新加载配置' })
          return
        }
        if (url.pathname === '/api/stop-execution') {
          if (!lifecycle.stopExecution) {
            json(400, { error: '当前运行模式不支持单独停止执行器' })
            return
          }
          await lifecycle.stopExecution()
          json(200, { ok: true, message: '执行器已停止（管理页保持运行）' })
          return
        }
        if (url.pathname === '/api/connections/apply') {
          if (!lifecycle.applyConnections) {
            json(200, { ok: true, applied: false, requiresRestart: true, message: '配置已保存，请重启执行器使其生效' })
            return
          }
          const result = await lifecycle.applyConnections()
          json(200, { ok: true, ...result })
          return
        }
        if (url.pathname === '/api/connections/channel') {
          const body = await readBody(req) as { channel?: string; action?: string; url?: string }
          const channel = body.channel
          const action = body.action
          const current = readAgentHostConfig(configPath)
          if (channel === 'listen') {
            if (action !== 'start' && action !== 'stop') throw new Error('无效的监听通道操作')
            if (!current.listen) throw new Error('请先填写服务端监听配置并保存')
            const updated = writeAgentHostConfig({ ...current, listen: { ...current.listen, enabled: action === 'start' } }, configPath)
            const applied = lifecycle.applyConnections ? await lifecycle.applyConnections() : undefined
            json(200, {
              ok: true, config: updated, applied: applied?.applied ?? false,
              message: action === 'start' ? '服务端监听已开启' : '服务端监听已停止',
            })
            return
          }
          if (channel === 'servers') {
            if (action !== 'start' && action !== 'stop') throw new Error('无效的客户端通道操作')
            const updated = writeAgentHostConfig({ ...current, serversEnabled: action === 'start' }, configPath)
            const applied = lifecycle.applyConnections ? await lifecycle.applyConnections() : undefined
            json(200, {
              ok: true, config: updated, applied: applied?.applied ?? false,
              message: action === 'start' ? '客户端主动连接已开启' : '客户端主动连接已全部断开',
            })
            return
          }
          if (channel === 'hub') {
            if (action !== 'start' && action !== 'stop') throw new Error('无效的 Manager Hub 通道操作')
            if (!current.hub) throw new Error('请先填写 Manager Hub 配置并保存')
            const updated = writeAgentHostConfig({ ...current, hub: { ...current.hub, enabled: action === 'start' } }, configPath)
            const applied = lifecycle.applyConnections ? await lifecycle.applyConnections() : undefined
            json(200, {
              ok: true, config: updated, applied: applied?.applied ?? false,
              message: action === 'start' ? 'Manager Hub 连接已开启' : 'Manager Hub 连接已断开',
            })
            return
          }
          if (channel === 'server') {
            if (action !== 'connect' && action !== 'disconnect' && action !== 'reconnect') throw new Error('无效的客户端连接操作')
            const targetKey = typeof body.url === 'string' ? (remoteClientUrlKey(body.url) ?? body.url.trim()) : ''
            if (!targetKey) throw new Error('请先填写有效的 SuperAgent 地址')
            const idx = current.servers.findIndex(item => (remoteClientUrlKey(item.url) ?? item.url.trim()) === targetKey)
            if (idx < 0) throw new Error('该 SuperAgent 地址尚未保存，请先点击「保存配置」')
            if (action === 'reconnect') {
              const reconnected = lifecycle.reconnectServer ? await lifecycle.reconnectServer(current.servers[idx]!.url) : false
              if (!reconnected) throw new Error('该连接当前未在运行，请先开启并连接')
              json(200, { ok: true, config: current, applied: true, message: '已触发重新连接' })
              return
            }
            const nextServers = current.servers.map((item, i) => i === idx ? { ...item, enabled: action === 'connect' } : item)
            const updated = writeAgentHostConfig({
              ...current,
              ...(action === 'connect' ? { serversEnabled: true } : {}),
              servers: nextServers,
            }, configPath)
            const applied = lifecycle.applyConnections ? await lifecycle.applyConnections() : undefined
            if (action === 'connect' && applied?.applied) {
              const live = lifecycle.connectionsStatus?.()?.servers.find(item => (remoteClientUrlKey(item.url) ?? item.url) === targetKey)
              if (live && live.state !== 'connected' && live.state !== 'connecting') {
                await lifecycle.reconnectServer?.(current.servers[idx]!.url)
              }
            }
            json(200, {
              ok: true, config: updated, applied: applied?.applied ?? false,
              message: action === 'connect' ? '已发起连接' : '已断开该 SuperAgent 连接',
            })
            return
          }
          throw new Error('未知的连接通道类型')
        }
        if (url.pathname === '/api/stop') {
          await lifecycle.stop()
          if (res.destroyed) lifecycle.afterStop()
          else {
            const close = () => {
              res.off('finish', close)
              res.off('close', close)
              lifecycle.afterStop()
            }
            res.once('finish', close)
            res.once('close', close)
            json(200, { ok: true, message: '执行器和管理页已停止' })
          }
          return
        }
      }
      json(404, { error: 'Not Found' })
    } catch (error) { json(400, { error: error instanceof Error ? error.message : String(error) }) }
  })
  server.on('upgrade', (req, socket, head) => {
    const { ok } = isAllowedOrigin(req)
    if (!ok) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    void providerActions.handleUpgrade(
      req,
      socket,
      head,
      url.pathname,
      configPath,
      () => lifecycle?.workspaceStateDir?.() ?? readAgentHostStateDir(configPath),
    ).then(handled => {
      if (!handled) socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
    }).catch(() => {
      try { socket.end('HTTP/1.1 500 Internal Server Error\r\n\r\n') } catch { /* ignore */ }
    })
  })
  server.once('close', () => providerActions.closeAll())
  server.listen(ui.port, ui.host)
  return server
}

async function readBody(req: import('node:http').IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}
