import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { defaultAgentHostUi, readAgentHostConfig, readAgentHostGitPolicy, readAgentHostStateDir, resolveConfigPath, validateAgentHostUi, writeAgentHostConfig, type AgentHostUiAddress } from './config.ts'
import { agentHostStatus } from './process-control.ts'
import { discoverAgentHostProviders } from './providers.ts'
import { page } from './ui/page.ts'
import { routeLocalAgentConfig } from './agent-config-web.ts'
import { listAgentHostWorkspaces } from './workspaces.ts'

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

interface WebLifecycle {
  start(): Promise<void>
  restart(): Promise<void>
  stop(): Promise<void>
  afterStop(): void
  executionError(): string | undefined
  workspaceStateDir?(): string
}

export function startAgentHostWeb(configPathInput: string | undefined, ui: AgentHostUiAddress = defaultAgentHostUi, lifecycle?: WebLifecycle) {
  validateAgentHostUi(ui, true)
  const configPath = resolveConfigPath(configPathInput)
  const probes = new Map<string, ReturnType<typeof discoverAgentHostProviders>>()
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const json = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)) }
    try {
      const host = req.headers.host?.toLowerCase()
      const authority = host?.match(/^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::(\d+))?$/)
      if (!authority || Number(authority[2] ?? 80) !== req.socket.localPort
        || (req.headers.origin && req.headers.origin !== `http://${host}`)) {
        json(403, { error: '请从 AgentHost 的本机地址打开管理页面。' })
        return
      }
      if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page); return }
      if (req.method === 'GET' && url.pathname === '/api/config') { json(200, readAgentHostConfig(configPath)); return }
      if (req.method === 'GET' && url.pathname === '/api/addresses') { json(200, localAddresses()); return }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        json(200, { ...await agentHostStatus(configPath), executionError: lifecycle?.executionError() })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/workspaces') {
        const stateDir = lifecycle?.workspaceStateDir?.() ?? readAgentHostStateDir(configPath)
        res.setHeader('cache-control', 'no-store')
        json(200, await listAgentHostWorkspaces(stateDir))
        return
      }
      if (await routeLocalAgentConfig(req, res, url.pathname, configPath, json)) return
      if (req.method === 'GET' && url.pathname === '/api/providers') {
        const stateDir = readAgentHostStateDir(configPath)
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
  server.listen(ui.port, ui.host)
  return server
}

async function readBody(req: import('node:http').IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}
