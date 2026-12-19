/** Local Web UI action routes for AgentHost: CLI install, model provider config, auth terminal SSE, and model test. */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Duplex } from 'node:stream'
import type { AgentAuthTerminalEvent } from '@superagent-studio/contracts/agent-auth-terminal'
import type { JsonRpcMessage } from '@superagent-studio/contracts/remote-protocol'
import { defaultLocalProviderCatalog } from '../../providers/registry.ts'
import { acceptWebSocketUpgrade } from '../ws-transport.ts'
import { NodeAgentConfigStore } from './agent-config-store.ts'
import { NodeAgentConfigService } from './agent-config.ts'
import { AgentAuthTerminalManager, type AgentAuthTerminalOptions } from './auth-terminal.ts'
import { AGENT_HOST_CLI_PACKAGES, checkCliUpdates, installManagedCli, uninstallManagedCli, type NpmExecOptions } from './cli-installer.ts'
import { readAgentHostConfig, readAgentHostStateDir } from './config.ts'
import { runAgentModelTest } from './model-test.ts'
import {
  fetchAgentModelProviderModels,
  getAgentModelProviderView,
  saveAgentModelProviderConfig,
  syncAgentHostManagedHomes,
  type FetchAgentModelProviderModelsInput,
  type SaveAgentModelProviderInput,
} from './provider-model-config.ts'

const MAX_BODY_BYTES = 128 * 1024
const MAX_BUFFERED_EVENTS = 500

interface AuthStreamState {
  readonly providerId: string
  readonly buffer: AgentAuthTerminalEvent[]
  ended: boolean
  client?: ServerResponse
  heartbeat?: ReturnType<typeof setInterval>
}

export interface LocalProviderActionsDeps {
  readonly authOptions?: AgentAuthTerminalOptions
  readonly npmOptions?: NpmExecOptions
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体超出大小限制')
    chunks.push(bytes)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('请求体必须是 JSON 对象')
  }
  return parsed as Record<string, unknown>
}

function writeSseEvent(res: ServerResponse, event: AgentAuthTerminalEvent): void {
  if (res.writableEnded || res.destroyed) return
  res.write(`data: ${JSON.stringify(event)}\n\n`)
}

export function createLocalProviderActions(deps: LocalProviderActionsDeps = {}) {
  const streams = new Map<string, AuthStreamState>()
  let authManager: AgentAuthTerminalManager | undefined

  const getAuthManager = () => {
    if (!authManager) {
      authManager = new AgentAuthTerminalManager(defaultLocalProviderCatalog, {
        ...deps.authOptions,
        // Read live process.env so newly synced managed config homes apply immediately.
        environment: deps.authOptions?.environment ?? process.env,
      })
    }
    return authManager
  }

  const cleanupStream = (sessionId: string) => {
    const state = streams.get(sessionId)
    if (!state) return
    if (state.heartbeat) clearInterval(state.heartbeat)
    if (state.client && !state.client.writableEnded) {
      try { state.client.end() } catch { /* ignore */ }
    }
    streams.delete(sessionId)
  }

  const pushStreamEvent = (sessionId: string, event: AgentAuthTerminalEvent) => {
    const state = streams.get(sessionId)
    if (!state) return
    if (state.client && !state.client.writableEnded && !state.client.destroyed) {
      writeSseEvent(state.client, event)
    } else if (state.buffer.length < MAX_BUFFERED_EVENTS) {
      state.buffer.push(event)
    }
    if (event.type === 'exit' || event.type === 'error') {
      state.ended = true
      if (state.client) cleanupStream(sessionId)
    }
  }

  async function resolveProviderBinary(stateDir: string, providerId: string): Promise<string | undefined> {
    const reg = defaultLocalProviderCatalog.get(providerId)
    if (!reg) return undefined
    const status = await reg.discovery?.probe({ stateDir }).catch(() => undefined)
    if (status?.state === 'available' && status.binaryPath) return status.binaryPath
    return undefined
  }

  async function route(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    configPath: string,
    json: (status: number, value: unknown) => void,
    resolveStateDir?: () => string,
    onProvidersChanged?: () => Promise<void>,
  ): Promise<boolean> {
    const stateDir = resolveStateDir?.() ?? readAgentHostStateDir(configPath)

    // 0. Non-blocking npm update check for installed CLIs
    if (pathname === '/api/providers/updates' && req.method === 'GET') {
      const parsedUrl = new URL(req.url ?? pathname, 'http://localhost')
      const idsParam = parsedUrl.searchParams.get('ids')
      const ids = idsParam
        ? idsParam.split(',').map(s => s.trim()).filter(s => Boolean(AGENT_HOST_CLI_PACKAGES[s]))
        : Object.keys(AGENT_HOST_CLI_PACKAGES)
      const refresh = parsedUrl.searchParams.get('refresh') === '1'
      const updates = await checkCliUpdates(ids, { ...deps.npmOptions, refresh })
      res.setHeader('cache-control', 'no-store')
      json(200, { updates })
      return true
    }

    // 1. CLI install / upgrade
    const installMatch = /^\/api\/providers\/([a-z0-9][a-z0-9-]{0,31})\/install$/.exec(pathname)
    if (installMatch && req.method === 'POST') {
      const providerId = installMatch[1]!
      if (!defaultLocalProviderCatalog.get(providerId)) {
        json(404, { error: `未知的智能体：${providerId}` })
        return true
      }
      const info = await installManagedCli(stateDir, providerId, deps.npmOptions)
      await onProvidersChanged?.().catch(() => {})
      res.setHeader('cache-control', 'no-store')
      const scopeHint = info.installScope === 'user-local' && info.installPrefix
        ? `（全局目录无写权限，已安装到用户目录 ${info.installPrefix}）`
        : ''
      json(200, { ok: true, providerId, ...info, message: `已安装 ${providerId} ${info.managedVersion ?? ''}${scopeHint}`.trim() })
      return true
    }

    // 2. CLI uninstall
    const uninstallMatch = /^\/api\/providers\/([a-z0-9][a-z0-9-]{0,31})\/uninstall$/.exec(pathname)
    if (uninstallMatch && req.method === 'POST') {
      const providerId = uninstallMatch[1]!
      if (!defaultLocalProviderCatalog.get(providerId)) {
        json(404, { error: `未知的智能体：${providerId}` })
        return true
      }
      const info = await uninstallManagedCli(stateDir, providerId, deps.npmOptions)
      await onProvidersChanged?.().catch(() => {})
      res.setHeader('cache-control', 'no-store')
      json(200, { ok: true, providerId, ...info, message: `已卸载 ${providerId}` })
      return true
    }

    // 3b. Fetch upstream models from Provider API (avoids CORS & reuses saved secret when blank)
    const fetchModelsMatch = /^\/api\/providers\/([a-z0-9][a-z0-9-]{0,31})\/model-provider\/fetch-models$/.exec(pathname)
    if (fetchModelsMatch && req.method === 'POST') {
      const providerId = fetchModelsMatch[1]!
      const body = await readJsonBody(req)
      const result = await fetchAgentModelProviderModels(
        stateDir,
        providerId,
        body as unknown as FetchAgentModelProviderModelsInput,
        deps.npmOptions?.fetchImpl,
      )
      res.setHeader('cache-control', 'no-store')
      json(200, { ok: true, models: result.models, endpoint: result.endpoint })
      return true
    }

    // 3. Model Provider config (GET / PUT)
    const modelProviderMatch = /^\/api\/providers\/([a-z0-9][a-z0-9-]{0,31})\/model-provider$/.exec(pathname)
    if (modelProviderMatch && (req.method === 'GET' || req.method === 'PUT')) {
      const providerId = modelProviderMatch[1]!
      syncAgentHostManagedHomes(stateDir)
      res.setHeader('cache-control', 'no-store')
      if (req.method === 'GET') {
        json(200, getAgentModelProviderView(stateDir, providerId))
        return true
      }
      const body = await readJsonBody(req)
      const view = saveAgentModelProviderConfig(stateDir, providerId, body as unknown as SaveAgentModelProviderInput)
      await onProvidersChanged?.().catch(() => {})
      json(200, { ok: true, config: view, message: view.mode === 'provider' ? '已保存自定义模型 Provider 配置并立即生效' : '已切换回 CLI 原生登录模式' })
      return true
    }

    // 4. Local model test
    const modelTestMatch = /^\/api\/providers\/([a-z0-9][a-z0-9-]{0,31})\/model-test$/.exec(pathname)
    if (modelTestMatch && req.method === 'POST') {
      const providerId = modelTestMatch[1]!
      const reg = defaultLocalProviderCatalog.get(providerId)
      if (!reg?.modelTest) {
        json(404, { error: `智能体 ${providerId} 暂不支持模型测试` })
        return true
      }
      syncAgentHostManagedHomes(stateDir)
      const body = await readJsonBody(req)
      const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined
      const sample = body.sample === 'reasoning' ? 'reasoning' : 'reply'
      const binary = await resolveProviderBinary(stateDir, providerId)
      if (!binary) {
        json(400, { error: `未检测到可用的 ${providerId} CLI，请先安装或重新检测` })
        return true
      }
      const config = readAgentHostConfig(configPath)
      const controller = new AbortController()
      req.once('close', () => { if (!res.writableEnded) controller.abort() })
      const db = new DatabaseSync(join(stateDir, 'agent-host.sqlite'))
      try {
        const configService = new NodeAgentConfigService(
          new NodeAgentConfigStore(db),
          defaultLocalProviderCatalog,
          config.providerPolicies,
        )
        const result = await runAgentModelTest(
          { providerId, sample, ...(model ? { model } : {}) },
          {
            binary,
            nodeId: config.nodeId || 'local-agent-host',
            resolveNodeOptions: spec => configService.resolve(spec)?.values,
          },
          controller.signal,
        )
        res.setHeader('cache-control', 'no-store')
        json(200, { ok: true, result })
      } finally {
        db.close()
      }
      return true
    }

    // 5. Auth terminal start
    const authStartMatch = /^\/api\/providers\/([a-z0-9][a-z0-9-]{0,31})\/auth\/start$/.exec(pathname)
    if (authStartMatch && req.method === 'POST') {
      const providerId = authStartMatch[1]!
      const reg = defaultLocalProviderCatalog.get(providerId)
      if (!reg?.authenticationTerminal) {
        json(404, { error: `智能体 ${providerId} 暂不支持界面交互式登录` })
        return true
      }
      syncAgentHostManagedHomes(stateDir)
      const binary = await resolveProviderBinary(stateDir, providerId)
      if (!binary) {
        json(400, { error: `未检测到可用的 ${providerId} CLI，请先安装或重新检测` })
        return true
      }
      const sessionId = randomUUID()
      const state: AuthStreamState = { providerId, buffer: [], ended: false }
      streams.set(sessionId, state)
      try {
        const { instructions } = await getAuthManager().start(
          sessionId,
          providerId,
          binary,
          event => pushStreamEvent(sessionId, event),
        )
        res.setHeader('cache-control', 'no-store')
        json(200, { ok: true, sessionId, providerId, instructions, binary })
      } catch (error) {
        streams.delete(sessionId)
        throw error
      }
      return true
    }

    // 6. Auth terminal stream (SSE)
    const authStreamMatch = /^\/api\/providers\/([a-z0-9][a-z0-9-]{0,31})\/auth\/([0-9a-f-]{36})\/stream$/i.exec(pathname)
    if (authStreamMatch && req.method === 'GET') {
      const [, providerId, sessionId] = authStreamMatch
      const state = streams.get(sessionId!)
      if (!state || state.providerId !== providerId) {
        json(404, { error: '登录会话不存在或已结束' })
        return true
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      })
      state.client = res
      for (const buffered of state.buffer.splice(0)) {
        writeSseEvent(res, buffered)
      }
      if (state.ended) {
        cleanupStream(sessionId!)
        return true
      }
      state.heartbeat = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n')
      }, 15_000)
      state.heartbeat.unref?.()
      req.once('close', () => {
        if (state.client === res) state.client = undefined
        if (state.heartbeat) {
          clearInterval(state.heartbeat)
          state.heartbeat = undefined
        }
        if (state.ended) streams.delete(sessionId!)
      })
      return true
    }

    // 7. Auth terminal input / resize / close
    const authActionMatch = /^\/api\/providers\/([a-z0-9][a-z0-9-]{0,31})\/auth\/([0-9a-f-]{36})\/(input|resize|close)$/i.exec(pathname)
    if (authActionMatch && req.method === 'POST') {
      const [, providerId, sessionId, action] = authActionMatch
      const state = streams.get(sessionId!)
      if (action === 'close') {
        authManager?.close(sessionId!, '已手动关闭登录终端')
        cleanupStream(sessionId!)
        json(200, { ok: true })
        return true
      }
      if (!state || state.providerId !== providerId) {
        json(404, { error: '登录会话不存在或已结束' })
        return true
      }
      const body = await readJsonBody(req)
      if (action === 'input') {
        if (typeof body.data !== 'string') throw new Error('无效的终端输入')
        getAuthManager().input(sessionId!, body.data)
      } else if (action === 'resize') {
        const cols = Number(body.cols)
        const rows = Number(body.rows)
        getAuthManager().resize(sessionId!, cols, rows)
      }
      json(200, { ok: true })
      return true
    }

    return false
  }

  function closeAll(): void {
    authManager?.closeAll('AgentHost 管理服务已关闭')
    for (const sessionId of [...streams.keys()]) cleanupStream(sessionId)
  }

  async function handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    pathname: string,
    configPath: string,
    resolveStateDir?: () => string,
  ): Promise<boolean> {
    const match = /^\/ws\/auth-terminal\/([a-z0-9][a-z0-9-]{0,31})$/.exec(pathname)
    if (!match) return false
    const providerId = match[1]!
    const reg = defaultLocalProviderCatalog.get(providerId)
    if (!reg?.authenticationTerminal) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
      return true
    }
    const transport = acceptWebSocketUpgrade(req, socket, head)
    if (!transport) return true

    const stateDir = resolveStateDir?.() ?? readAgentHostStateDir(configPath)
    const sessionId = randomUUID()
    let closed = false
    let started = false
    const sendJson = (payload: Record<string, unknown>) => {
      if (closed) return
      try { transport.send(payload as unknown as JsonRpcMessage) } catch { /* socket closed */ }
    }

    transport.onClose(() => {
      closed = true
      if (started) getAuthManager().close(sessionId, 'Browser terminal disconnected')
    })

    transport.onMessage(raw => {
      const msg = raw as unknown as { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown }
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'input' && typeof msg.data === 'string' && started) {
        try { getAuthManager().input(sessionId, msg.data) } catch { /* ignore stale */ }
      } else if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number' && started) {
        try { getAuthManager().resize(sessionId, msg.cols, msg.rows) } catch { /* ignore stale */ }
      }
    })

    try {
      syncAgentHostManagedHomes(stateDir)
      const binary = await resolveProviderBinary(stateDir, providerId)
      if (!binary) {
        sendJson({ type: 'error', message: `未检测到可用的 ${providerId} CLI，请先安装或重新检测` })
        transport.close(1000, 'CLI unavailable')
        return true
      }
      if (closed) return true
      const { instructions } = await getAuthManager().start(
        sessionId,
        providerId,
        binary,
        event => {
          sendJson(event as unknown as Record<string, unknown>)
          if (event.type === 'exit' || event.type === 'error') {
            started = false
          }
        },
      )
      if (closed) {
        getAuthManager().close(sessionId, 'Browser terminal disconnected before ready')
        return true
      }
      started = true
      sendJson({ type: 'ready', instructions, cols: 100, rows: 30 })
    } catch (error) {
      sendJson({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      transport.close(1011, 'Auth start failed')
    }
    return true
  }

  return { route, handleUpgrade, closeAll }
}
