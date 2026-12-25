import { randomUUID } from 'node:crypto'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AgentModelTestRequest } from '../../../shared/agent-model-test.js'
import type { AgentAuthTerminalEvent } from '../../../shared/agent-auth-terminal.js'
import { remoteNodeLoad } from '@superagent-studio/contracts/remote-protocol'
import type { ExecutionHubClient, ExecutionHubNode } from '../../../shared/types.js'
import { HOST, PORT } from '../../infra/exec.js'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { authenticateHubToken, createHubClient, HubStoreError, listHubClients, revokeHubClient, type HubClientType } from './store.js'
import { listHubConnectionAddresses } from './connection-addresses.js'
import { readAgentAuthTerminalCapability, readSelfUpdateCapability, registrationInfo } from './registration.js'
import { parseNodeStorageUsageSnapshot, readStorageUsageCapability, type NodeStorageUsageSnapshot } from '@superagent-studio/contracts/storage-usage'
import { configRevisionPattern, HubAgentConfigError, readAgentConfigCapability, routeHubAgentConfig } from './agent-config.js'
import { HubNodeRpc, HubNodeRpcError } from './node-rpc.js'
import { AgentModelTestHttpError, MODEL_TEST_WAIT_MS, readModelTestCapability, readModelTestResult } from '../agent-model-test-protocol.js'
import { routeHubModelTest } from './model-test.js'
import { collectManagementPreview, MANAGEMENT_PREVIEW_VERSION, requestManagementAction, type ManagementActionQuery, type ManagementPreviewQuery } from '@superagent-studio/contracts/management-preview'
import { protectedManagementRequest, serveManagementPreview } from '@superagent-studio/agent-host/remote/management/preview-http'

interface HubChannel {
  id: string
  controller: WebSocket
  clientId: string
  profileId?: string
  relay?: WebSocket
  requested: boolean
  ready: boolean
  deadline: ReturnType<typeof setTimeout>
}
interface HubNode {
  nodeId: string
  nodeCredentialId: string
  connectedAt: string
  node: WebSocket
  channels: Map<string, HubChannel>
  nodeSeenAt: string
  nodeInfo: ExecutionHubNode['node']
  rpc: HubNodeRpc
}
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024
const byteLength = (data: RawData) => Array.isArray(data) ? data.reduce((total, item) => total + item.byteLength, 0) : data.byteLength
const rawText = (data: RawData) => Array.isArray(data)
  ? Buffer.concat(data).toString('utf8')
  : data instanceof ArrayBuffer ? Buffer.from(new Uint8Array(data)).toString('utf8') : Buffer.from(data).toString('utf8')
const tokenOf = (req: IncomingMessage) => {
  const header = req.headers.authorization
  if (typeof header === 'string' && header.startsWith('Bearer ')) return header.slice(7).trim()
  const protocols = req.headers['sec-websocket-protocol']
  if (typeof protocols === 'string') return protocols.split(',').map(value => value.trim()).find(value => value.startsWith('bearer.'))?.slice(7)
}

export class ExecutionHub {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024, perMessageDeflate: false })
  private readonly nodes = new Map<string, HubNode>()
  private readonly recentlyOffline = new Map<string, ExecutionHubNode>()
  private readonly pendingNodes = new Map<WebSocket, string>()
  private readonly heartbeat: ReturnType<typeof setInterval>
  constructor(private readonly server: Server) {
    server.on('upgrade', this.upgrade)
    const waiting = new WeakSet<WebSocket>()
    this.heartbeat = setInterval(() => {
      for (const socket of this.wss.clients) {
        if (socket.readyState !== WebSocket.OPEN) continue
        if (waiting.has(socket)) { socket.terminate(); continue }
        waiting.add(socket)
        socket.once('pong', () => waiting.delete(socket))
        socket.ping()
      }
    }, 20_000)
    this.heartbeat.unref()
  }

  private upgrade = (req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!url.pathname.startsWith('/ws/execution-hub/')) return
    const route = url.pathname.slice('/ws/execution-hub/'.length)
    const type: HubClientType | undefined = route === 'node' || route === 'channel' ? 'executor' : route === 'controller' ? 'superagent' : undefined
    if (!type) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return }
    let client: ReturnType<typeof authenticateHubToken>
    try {
      client = authenticateHubToken(tokenOf(req), type)
    } catch {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    if (!client) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return }
    const node = this.nodes.get(url.searchParams.get('nodeId')?.trim() ?? '')
    const channel = node?.channels.get(url.searchParams.get('channelId') ?? '')
    if (route !== 'node' && (!node || node.node.readyState !== WebSocket.OPEN)) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return
    }
    if (route === 'channel' && (node?.nodeCredentialId !== client.id || !channel?.requested || channel.relay)) {
      socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n'); socket.destroy(); return
    }
    this.wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate())
      if (route === 'node') this.connectNode(ws, client.id)
      else if (route === 'channel') this.connectRelay(ws, node!, channel!)
      else this.connectController(ws, client.id, node!, protectedManagementRequest(req))
    })
  }

  private connectNode(socket: WebSocket, credentialId: string): void {
    let node: HubNode | undefined
    this.pendingNodes.set(socket, credentialId)
    const deadline = setTimeout(() => socket.close(4008, 'Missing hub.register'), 15_000)
    socket.on('pong', () => { if (node) node.nodeSeenAt = new Date().toISOString() })
    socket.on('message', (data: RawData, binary: boolean) => {
      if (socket.readyState !== WebSocket.OPEN) return
      if (binary) return socket.close(4002, 'Registration requires JSON')
      try {
        const message = JSON.parse(rawText(data))
        if (node) {
          if (this.nodes.get(node.nodeId) !== node) return
          node.nodeSeenAt = new Date().toISOString()
          node.rpc.receive(message, byteLength(data))
          if (message.method === 'hub.ping' && message.id != null) {
            Object.assign(node.nodeInfo, remoteNodeLoad(message.params))
            socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { version: 2 } }))
          } else if (message.method === 'node.agentConfig.changed' && message.id === undefined && message.jsonrpc === '2.0'
            && byteLength(data) <= 64 * 1024) {
            const { providerId, revision } = message.params ?? {}
            if (node.nodeInfo.agentConfig?.providers.includes(providerId) && typeof revision === 'string' && configRevisionPattern.test(revision)) {
              node.nodeInfo.agentConfigRevisions = { ...node.nodeInfo.agentConfigRevisions, [providerId]: revision }
            }
          }
          return
        }
        if (message.method !== 'hub.register' || message.id == null || message.params?.version !== 2
          || typeof message.params.nodeId !== 'string' || !message.params.nodeId.trim()) {
          return socket.close(4002, 'Expected hub.register v2')
        }
        const nodeId = message.params.nodeId.trim()
        const nodeInfo = registrationInfo(message.params)
        if (message.params.managementPreviewVersion === MANAGEMENT_PREVIEW_VERSION) nodeInfo.previewConnectionId = randomUUID()
        const agentConfig = readAgentConfigCapability(message.params.agentConfig, nodeInfo.providers.map(item => item.providerId))
        if (agentConfig) nodeInfo.agentConfig = agentConfig
        const agentModelTest = readModelTestCapability(message.params.agentModelTest,
          new Set(nodeInfo.providers.filter(item => item.probe.state === 'available').map(item => item.providerId)))
        if (agentModelTest) nodeInfo.agentModelTest = agentModelTest
          const agentAuthTerminal = readAgentAuthTerminalCapability(message.params.agentAuthTerminal,
            nodeInfo.providers.filter(item => item.probe.state === 'available').map(item => item.providerId))
          if (agentAuthTerminal) nodeInfo.agentAuthTerminal = agentAuthTerminal
          const selfUpdate = readSelfUpdateCapability(message.params.selfUpdate)
          if (selfUpdate) nodeInfo.selfUpdate = selfUpdate
          const storageUsage = readStorageUsageCapability(message.params.storageUsage)
          if (storageUsage) nodeInfo.storageUsage = storageUsage
        const previous = this.nodes.get(nodeId)
        if (previous && previous.nodeCredentialId !== credentialId) return socket.close(4003, 'Node already registered')
        if (previous) this.disconnectNode(previous, 'Node reconnected')
        clearTimeout(deadline)
        this.pendingNodes.delete(socket)
        const now = new Date().toISOString()
        node = { nodeId, nodeCredentialId: credentialId, channels: new Map(), connectedAt: now,
          node: socket, nodeSeenAt: now, nodeInfo, rpc: new HubNodeRpc(socket) }
        this.nodes.set(nodeId, node)
        this.recentlyOffline.delete(nodeId)
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { version: 2,
          ...(nodeInfo.previewConnectionId ? { managementPreviewVersion: MANAGEMENT_PREVIEW_VERSION } : {}),
          ...(agentConfig ? { agentConfigVersion: agentConfig.version } : {}),
          ...(agentModelTest ? { agentModelTestVersion: agentModelTest.version } : {}),
            ...(agentAuthTerminal ? { agentAuthTerminalVersion: agentAuthTerminal.version } : {}),
          ...(selfUpdate ? { selfUpdateVersion: selfUpdate.version } : {}),
          ...(storageUsage ? { storageUsageVersion: storageUsage.version } : {}),
        } }))
      } catch { socket.close(4002, 'Invalid registration') }
    })
    socket.on('close', () => {
      clearTimeout(deadline)
      this.pendingNodes.delete(socket)
      if (node) this.disconnectNode(node, 'Node disconnected')
    })
  }

  private disconnectNode(node: HubNode, reason: string) {
    if (this.nodes.get(node.nodeId) !== node) return
    if (node.nodeInfo.agentConfig && reason !== 'Hub client revoked' && reason !== 'Manager stopping') {
      const { previewConnectionId: _connection, ...offline } = node.nodeInfo
      this.recentlyOffline.set(node.nodeId, { ...this.nodeView(node), node: offline, nodeConnected: false, controllerConnected: false })
      if (this.recentlyOffline.size > 128) this.recentlyOffline.delete(this.recentlyOffline.keys().next().value!)
    }
    this.nodes.delete(node.nodeId)
    node.rpc.close('执行器节点在确认操作前断开连接')
    for (const channel of node.channels.values()) this.disconnectChannel(node, channel, reason)
    node.node.close(4008, reason)
  }

  private disconnectChannel(node: HubNode, channel: HubChannel, reason: string) {
    if (!node.channels.delete(channel.id)) return
    clearTimeout(channel.deadline)
    channel.controller.close(4004, reason)
    channel.relay?.close(4004, reason)
  }

  private connectController(socket: WebSocket, credentialId: string, node: HubNode, secureController: boolean): void {
    const id = randomUUID()
    const channel: HubChannel = { id, controller: socket, clientId: credentialId, requested: false, ready: false,
      deadline: setTimeout(() => this.disconnectChannel(node, channel, 'Hub handshake timeout'), 30_000) }
    node.channels.set(id, channel)
    socket.on('close', () => this.disconnectChannel(node, channel, 'Controller disconnected'))
    socket.on('message', (data: RawData, binary: boolean) => {
      if (!node.channels.has(id)) return
      if (!channel.requested) {
        if (binary) return socket.close(4002, 'Expected hub.ready v2')
        let message: { method?: string; params?: { nodeId?: string; version?: number; profileId?: string } }
        try { message = JSON.parse(rawText(data)) } catch { return socket.close(4002, 'Invalid hub.ready') }
        if (message?.method !== 'hub.ready' || message.params?.nodeId !== node.nodeId || message.params.version !== 2) {
          return socket.close(4002, 'Expected hub.ready v2')
        }
        const profileId = typeof message.params.profileId === 'string'
          ? message.params.profileId.trim().slice(0, 128) || undefined
          : undefined
        if (profileId) channel.profileId = profileId
        channel.requested = true
        node.node.send(JSON.stringify({ jsonrpc: '2.0', method: 'hub.attach', params: {
          channelId: id, clientId: credentialId, ...(secureController ? { secureController: true } : {}),
        } }))
        return
      }
      if (channel.relay?.readyState !== WebSocket.OPEN) return socket.close(4002, 'Channel not ready')
      this.forward(channel.relay, data, binary, socket)
    })
  }

  private connectRelay(socket: WebSocket, node: HubNode, channel: HubChannel) {
    channel.relay = socket
    socket.on('close', (code) => this.disconnectChannel(node, channel,
      code === 4003 ? 'Owner mismatch' : 'AgentHost channel closed'))
    socket.on('message', (data: RawData, binary: boolean) => {
      if (!node.channels.has(channel.id) || channel.controller.readyState !== WebSocket.OPEN) return
      node.nodeSeenAt = new Date().toISOString()
      if (!channel.ready && !binary) {
        try {
          const message = JSON.parse(rawText(data))
          if (message?.method === 'hub.bound') {
            const params = message.params
            if (params?.nodeId !== node.nodeId || params.nodeIncarnation !== node.nodeInfo.nodeIncarnation
              || typeof params.controlPlaneIncarnation !== 'string' || !params.controlPlaneIncarnation.trim()) {
              return this.disconnectChannel(node, channel, 'Invalid hub.bound identity')
            }
            channel.ready = true
            clearTimeout(channel.deadline)
          }
        } catch { return socket.close(4002, 'Invalid handshake') }
      }
      this.forward(channel.controller, data, binary, socket)
    })
  }
  private forward(destination: WebSocket, data: RawData, binary: boolean, source: WebSocket): void {
    if (destination.bufferedAmount + byteLength(data) > MAX_BUFFERED_BYTES) {
      source.close(4009, 'Hub relay backpressure limit exceeded')
      return
    }
    destination.send(data, { binary })
  }

  private nodeView(node: HubNode): ExecutionHubNode {
    return {
      relayVersion: 2,
      nodeId: node.nodeId, createdAt: node.connectedAt,
      nodeConnected: node.node.readyState === WebSocket.OPEN,
      controllerConnected: [...node.channels.values()].some(channel => channel.ready && channel.controller.readyState === WebSocket.OPEN),
      nodeSeenAt: node.nodeSeenAt,
      executorClientId: node.nodeCredentialId,
      node: node.nodeInfo,
    }
  }
  listNodes(): ExecutionHubNode[] {
    return [...this.nodes.values()].map(node => this.nodeView(node))
  }
  listManagementNodes(): ExecutionHubNode[] {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000
    for (const [nodeId, node] of this.recentlyOffline) {
      if (Date.parse(node.nodeSeenAt) < cutoff) this.recentlyOffline.delete(nodeId)
    }
    return [...this.listNodes(), ...this.recentlyOffline.values()]
  }
  attached(nodeId: string, clientId: string) {
    return [...(this.nodes.get(nodeId)?.channels.values() ?? [])].some(channel => channel.ready && channel.clientId === clientId)
  }
  attachedProjects(clientId: string): { profileId: string; nodeIds: string[] }[] {
    const byProject = new Map<string, Set<string>>()
    for (const node of this.nodes.values()) {
      for (const channel of node.channels.values()) {
        if (!channel.ready || channel.clientId !== clientId || !channel.profileId) continue
        let set = byProject.get(channel.profileId)
        if (!set) { set = new Set(); byProject.set(channel.profileId, set) }
        set.add(node.nodeId)
      }
    }
    return [...byProject.entries()].map(([profileId, nodeIds]) => ({ profileId, nodeIds: [...nodeIds] }))
  }
  discoverNodes(token: string | undefined) {
    if (!authenticateHubToken(token, 'superagent')) throw new Error('无效的 SuperAgent Hub 令牌')
    return this.listNodes().filter(node => node.nodeConnected).map(({ node, ...summary }) => {
      const { agentConfig: _managementAccess, agentConfigRevisions: _managementRevisions,
        agentModelTest: _modelTest, agentAuthTerminal: _authTerminal, previewConnectionId: _preview, ...visible } = node
      return { ...summary, node: visible }
    })
  }

  async agentConfigRequest(nodeId: string, executorId: string, providerId: string,
    method: 'get' | 'apply' | 'getOperation', params: Record<string, unknown>) {
    const node = this.nodes.get(nodeId)
    if (!node || node.node.readyState !== WebSocket.OPEN) throw new HubAgentConfigError(503, 'offline', '执行器节点当前未连接 Hub。')
    if (node.nodeCredentialId !== executorId) throw new HubAgentConfigError(409, 'nodeChanged', '节点的执行器身份已变化，请重新打开配置。')
    const capability = node.nodeInfo.agentConfig
    if (!capability?.providers.includes(providerId)) throw new HubAgentConfigError(404, 'unsupportedProvider', '节点未开放该智能体的配置。')
    if (method !== 'get' && capability.access !== 'manage') throw new HubAgentConfigError(403, 'forbidden', '该节点只允许 SuperAgent Studio 查看配置。')
    const response = await node.rpc.request(`node.agentConfig.${method}`, params)
    if (this.nodes.get(nodeId) !== node) throw new HubAgentConfigError(503, 'confirmationPending', '节点连接已变化，请查询本次保存结果。')
    return response
  }

  async testAgentModel(nodeId: string, executorId: string, incarnation: string, providerId: string,
    input: AgentModelTestRequest, signal: AbortSignal) {
    const node = this.nodes.get(nodeId)
    if (!node || node.node.readyState !== WebSocket.OPEN) throw new AgentModelTestHttpError(503, 'offline', '执行器节点当前未连接 Hub。')
    const nodeChanged = () => new AgentModelTestHttpError(409, 'nodeChanged', '节点连接身份已变化，请重新打开模型测试。')
    if (node.nodeCredentialId !== executorId || node.nodeInfo.nodeIncarnation !== incarnation) throw nodeChanged()
    const capability = node.nodeInfo.agentModelTest?.providers.find(item => item.providerId === providerId)
    if (!capability) throw new AgentModelTestHttpError(409, 'unsupportedProvider', '该节点未开放此智能体的模型测试，请检查 AgentHost 版本和设置。')
    if (input.model && !capability.modelOverride) throw new AgentModelTestHttpError(400, 'modelOverrideUnsupported', '该智能体不支持临时指定模型。')
    let reply: unknown
    try {
      reply = await node.rpc.request('node.agentModelTest.run', { ...input, providerId },
        { timeoutMs: MODEL_TEST_WAIT_MS, signal, cancelOnTimeout: true })
    } catch (error) {
      if (this.nodes.get(nodeId) !== node) throw nodeChanged()
      if (error instanceof HubNodeRpcError) {
        throw new AgentModelTestHttpError(error.code === 'invalidReply' ? 502 : 503, error.code, error.message)
      }
      throw error
    }
    if (this.nodes.get(nodeId) !== node) throw nodeChanged()
    return readModelTestResult(reply, providerId)
  }

  async openAgentAuthTerminal(nodeId: string, executorId: string, incarnation: string, providerId: string,
    sessionId: string, onEvent: (event: AgentAuthTerminalEvent) => void, signal: AbortSignal) {
    const node = this.nodes.get(nodeId)
    if (!node || node.node.readyState !== WebSocket.OPEN) throw new AgentModelTestHttpError(503, 'offline', '执行器节点当前未连接 Hub。')
    const changed = () => new AgentModelTestHttpError(409, 'nodeChanged', '节点连接身份已变化，请重新打开登录终端。')
    if (node.nodeCredentialId !== executorId || node.nodeInfo.nodeIncarnation !== incarnation) throw changed()
    const capability = node.nodeInfo.agentAuthTerminal?.providers.find(item => item.providerId === providerId)
    if (!capability) throw new AgentModelTestHttpError(409, 'unsupportedProvider', '该节点未通过加密 Hub 通道开放此智能体登录。')
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) throw new AgentModelTestHttpError(400, 'invalidRequest', '登录终端会话 ID 无效。')
    let closed = false
    let abortListener: (() => void) | undefined
    const close = (reason = '登录终端已关闭') => {
      if (closed) return
      closed = true
      if (abortListener) signal.removeEventListener('abort', abortListener)
      offEvent()
      offClose()
      if (this.nodes.get(nodeId) === node) {
        try { node.rpc.notify('hub.agentAuthTerminal.close', { sessionId, reason: reason.slice(0, 200) }) } catch { /* Node is already disconnected. */ }
      }
    }
    const offEvent = node.rpc.onNotification('node.agentAuthTerminal.event', value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return
      const event = value as Record<string, unknown>
      if (event.sessionId !== sessionId) return
      if (event.type === 'output' && typeof event.data === 'string' && Buffer.byteLength(event.data) <= 48 * 1024) {
        onEvent({ type: 'output', data: event.data })
      } else if (event.type === 'exit' && Number.isInteger(event.exitCode) && Number.isInteger(event.signal)) {
        onEvent({ type: 'exit', exitCode: Number(event.exitCode), signal: Number(event.signal) })
      } else if (event.type === 'error' && typeof event.message === 'string') {
        onEvent({ type: 'error', message: event.message.slice(0, 500) })
      }
    })
    const offClose = node.rpc.onClose(reason => onEvent({ type: 'error', message: reason.slice(0, 500) }))
    abortListener = () => close('SuperAgent Studio 登录终端已断开')
    signal.addEventListener('abort', abortListener, { once: true })
    try {
      const reply = await node.rpc.request('node.agentAuthTerminal.start', { sessionId, providerId },
        { timeoutMs: 10_000, signal, cancelOnTimeout: true })
      if (this.nodes.get(nodeId) !== node) throw changed()
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)
        || (reply as Record<string, unknown>).sessionId !== sessionId
        || typeof (reply as Record<string, unknown>).instructions !== 'string'
        || ((reply as Record<string, unknown>).instructions as string).length > 2000) {
        throw new AgentModelTestHttpError(502, 'invalidReply', 'AgentHost 返回了无效的登录终端响应。')
      }
      return {
        sessionId,
        instructions: (reply as { instructions: string }).instructions,
        input: (data: string) => {
          if (closed || this.nodes.get(nodeId) !== node || node.nodeCredentialId !== executorId
            || node.nodeInfo.nodeIncarnation !== incarnation) throw changed()
          node.rpc.notify('hub.agentAuthTerminal.input', { sessionId, data })
        },
        resize: (cols: number, rows: number) => {
          if (closed || this.nodes.get(nodeId) !== node || node.nodeCredentialId !== executorId
            || node.nodeInfo.nodeIncarnation !== incarnation) throw changed()
          node.rpc.notify('hub.agentAuthTerminal.resize', { sessionId, cols, rows })
        },
        close,
      }
    } catch (error) {
      close('登录终端启动失败')
      if (this.nodes.get(nodeId) !== node) throw changed()
      if (error instanceof HubNodeRpcError) throw new AgentModelTestHttpError(503, error.code, error.message)
      throw error
    }
  }

  actOnManagement(query: ManagementActionQuery, signal: AbortSignal) {
    const { nodeId, connection } = query
    const node = this.nodes.get(nodeId)
    return requestManagementAction(node, query, signal,
      () => !!node && this.nodes.get(nodeId) === node && node.node.readyState === WebSocket.OPEN && node.nodeInfo.previewConnectionId === connection,
      () => this.readManagementPreview({ nodeId, connection, resource: 'status' }, signal),
      (command, timeoutMs) => node!.rpc.request('node.management.act', command, { timeoutMs, signal, cancelOnTimeout: true }))
  }

  readManagementPreview({ nodeId, connection, resource }: ManagementPreviewQuery, signal: AbortSignal) {
    const node = this.nodes.get(nodeId)
    return collectManagementPreview(resource, signal,
      () => !!node && this.nodes.get(nodeId) === node && node.node.readyState === WebSocket.OPEN && node.nodeInfo.previewConnectionId === connection,
      (params, deadline) => node!.rpc.request('node.management.read', params, { timeoutMs: 30_000, signal: deadline, cancelOnTimeout: true }))
  }

  async lifecycleNode(nodeId: string, action: 'start' | 'restart' | 'stop'): Promise<unknown> {
    const node = this.nodes.get(nodeId)
    if (!node?.node || node.node.readyState !== WebSocket.OPEN) throw new Error('执行器节点当前未连接 Hub')
    const result = await node.rpc.request('node.lifecycle', { action, requestId: randomUUID() }) as { accepted?: boolean; message?: string } | null
    if (result?.accepted !== true) throw new Error(result?.message ?? '执行器节点未接受操作')
    return result
  }
  async selfUpdateNode(nodeId: string, input: { action: 'check' | 'apply'; refresh?: boolean; version?: string; registry?: string }): Promise<unknown> {
    const node = this.nodes.get(nodeId)
    if (!node?.node || node.node.readyState !== WebSocket.OPEN) throw new Error('执行器节点当前未连接 Hub')
    if (!node.nodeInfo.selfUpdate) throw new Error('该节点 AgentHost 版本暂不支持远程自更新')
    if (input.action === 'check') {
      return node.rpc.request('node.selfUpdate.check', { refresh: input.refresh === true }, { timeoutMs: 15_000 })
    }
    return node.rpc.request('node.selfUpdate.apply', {
      ...(input.version ? { version: input.version } : {}),
      ...(input.registry ? { registry: input.registry } : {}),
    }, { timeoutMs: 190_000 })
  }
  async storageUsageNode(nodeId: string, signal?: AbortSignal): Promise<NodeStorageUsageSnapshot> {
    const node = this.nodes.get(nodeId)
    if (!node?.node || node.node.readyState !== WebSocket.OPEN) throw new Error('执行器节点当前未连接 Hub')
    if (!node.nodeInfo.storageUsage) throw new Error('该节点 AgentHost 版本暂不支持空间扫描')
    const reply = await node.rpc.request('node.storage.usage', {}, { timeoutMs: 30_000, signal, cancelOnTimeout: true })
    const parsed = parseNodeStorageUsageSnapshot(reply)
    if (!parsed) throw new Error('节点返回了无效的空间扫描结果')
    return parsed
  }
  revokeClient(id: string): boolean {
    const client = revokeHubClient(id)
    if (!client) return false
    if (client.type === 'executor') {
      for (const [socket, credentialId] of this.pendingNodes) {
        if (credentialId === id) socket.close(4008, 'Hub client revoked')
      }
      for (const [nodeId, node] of this.recentlyOffline) {
        if (node.executorClientId === id) this.recentlyOffline.delete(nodeId)
      }
    }
    for (const node of this.nodes.values()) {
      if (client.type === 'executor' && node.nodeCredentialId === id) this.disconnectNode(node, 'Hub client revoked')
      if (client.type === 'superagent') {
        for (const channel of node.channels.values()) if (channel.clientId === id) this.disconnectChannel(node, channel, 'Hub client revoked')
      }
    }
    return true
  }
  close(): void {
    this.server.off('upgrade', this.upgrade)
    clearInterval(this.heartbeat)
    for (const node of this.nodes.values()) this.disconnectNode(node, 'Manager stopping')
    for (const socket of this.wss.clients) socket.close(1001, 'Manager stopping')
    this.wss.close()
  }
}

export function routeExecutionHub(req: IncomingMessage, res: ServerResponse, url: URL, hub: ExecutionHub,
  context: {
    readBody(request: IncomingMessage, limit?: number): Promise<any>
    json(res: ServerResponse, status: number, body: unknown): void
    managerAuthorized?: boolean
    resolveProjectName?: (profileId: string) => string | undefined
  }) {
  const fail = (error: unknown, status = 400) => {
    context.json(res, error instanceof HubStoreError ? 503 : status, { error: error instanceof Error ? error.message : '执行器 Hub 操作失败' })
    return true
  }
  if (url.pathname === '/api/execution-hub/nodes' && req.method === 'GET') {
    try { context.json(res, 200, { nodes: hub.discoverNodes(tokenOf(req)) }) }
    catch (error) { return fail(error, 401) }
    return true
  }
  if (url.pathname === '/api/execution-hub/preview') {
    if (!context.managerAuthorized) return fail(new Error('需要登录 Studio'), 403)
    return serveManagementPreview(req, res, url, (query, signal) => hub.readManagementPreview(query, signal),
      (query, signal) => hub.actOnManagement(query, signal))
  }
  if (url.pathname === '/api/execution-hub' && req.method === 'GET') {
    let stored: ReturnType<typeof listHubClients>
    try { stored = listHubClients() } catch (error) { return fail(error) }
    const nodes = hub.listManagementNodes()
    const clients = stored.map((client): ExecutionHubClient => {
      const nodeIds = client.type === 'executor'
        ? nodes.filter(node => node.executorClientId === client.id).map(node => node.nodeId)
        : nodes.filter(node => hub.attached(node.nodeId, client.id)).map(node => node.nodeId)
      const projects = client.type === 'superagent'
        ? hub.attachedProjects(client.id).map((entry) => ({
            ...entry,
            name: context.resolveProjectName?.(entry.profileId) || entry.profileId,
          }))
        : undefined
      return { ...client, connected: client.type === 'executor'
        ? nodes.some(node => node.executorClientId === client.id && node.nodeConnected)
        : nodeIds.length > 0, nodeIds, ...(projects ? { projects } : {}) }
    })
    const secure = (req.headers['x-forwarded-proto'] ?? '').toString().split(',')[0]?.trim() === 'https'
      || (req.socket as import('node:tls').TLSSocket).encrypted === true
    context.json(res, 200, { clients, nodes, connectionAddresses: listHubConnectionAddresses(HOST, PORT, secure ? 'wss' : 'ws') }); return true
  }
  const modelTestRoute = routeHubModelTest(req, res, url, hub, context)
  if (modelTestRoute) return modelTestRoute
  const agentConfigRoute = routeHubAgentConfig(req, res, url, hub, context)
  if (agentConfigRoute) return agentConfigRoute
  if (url.pathname === '/api/execution-hub/clients' && req.method === 'POST') {
    return context.readBody(req).then(body => {
      try {
        const client: ExecutionHubClient = { ...createHubClient(body), connected: false, nodeIds: [] }
        context.json(res, 201, { client })
      }
      catch (error) { return fail(error) }
      return true
    })
  }
  const revoke = /^\/api\/execution-hub\/clients\/([^/]+)\/revoke$/.exec(url.pathname)
  if (revoke && req.method === 'POST') {
    let ok: boolean
    try { ok = hub.revokeClient(revoke[1]!) } catch (error) { return fail(error) }
    context.json(res, ok ? 200 : 404, { ok }); return true
  }
  const action = /^\/api\/execution-hub\/nodes\/([^/]+)\/(start|restart|stop)$/.exec(url.pathname)
  if (action && req.method === 'POST') {
    const [, nodeId, operation] = action
    return hub.lifecycleNode(decodeURIComponent(nodeId!), operation as 'start' | 'restart' | 'stop')
      .then(result => context.json(res, 200, { ok: true, result }))
      .catch(error => context.json(res, 409, { ok: false, error: String((error as Error).message ?? error) }))
      .then(() => true)
  }
  const selfUpdate = /^\/api\/execution-hub\/nodes\/([^/]+)\/self-update$/.exec(url.pathname)
  if (selfUpdate && req.method === 'POST') {
    const nodeId = decodeURIComponent(selfUpdate[1]!)
    return context.readBody(req).then(body => {
      const actionType = body?.action === 'apply' ? 'apply' : 'check'
      const version = typeof body?.version === 'string' && body.version.trim() ? body.version.trim() : undefined
      const registry = typeof body?.registry === 'string' && body.registry.trim() ? body.registry.trim() : undefined
      return hub.selfUpdateNode(nodeId, { action: actionType, refresh: body?.refresh === true, version, registry })
        .then(result => context.json(res, 200, { ok: true, result }))
        .catch(error => context.json(res, 409, { ok: false, error: String((error as Error).message ?? error) }))
    }).then(() => true)
  }
  return false
}
