import type { ExecutionLedgerStore } from '../ledger.ts'
import { AGENT_MODEL_TEST_VERSION, agentModelTestInput, modelTestFailure, type AgentModelTestResult } from '@superagent-studio/contracts/agent-model-test'
import type { ExecutionCommand, ExecutionGateway } from '@superagent-studio/contracts/hosted'
import type { NodeLifecycleResult, RemoteTransport } from '@superagent-studio/contracts/remote-protocol'
import { MANAGEMENT_PREVIEW_VERSION, type ManagementAccess } from '@superagent-studio/contracts/management-preview'
import { createEndpointGateway, createEndpointWorkspaceRemover, type EndpointOwnership } from './endpoint-ownership.ts'
import { RemoteHostBridge, type RemoteHostBridgeConfig } from './host-bridge.ts'
import { JsonRpcPeer } from './json-rpc-peer.ts'
import { connectWebSocketTransport } from './ws-transport.ts'
import { bindHubAgentConfig } from './management/agent-config-hub.ts'
import { managementActor, secureManagementEndpoint } from './management/config.ts'
import { withManagementAccess } from './management/preview.ts'
import type { AgentConfigAccess } from './management/agent-config-protocol.ts'
import type { NodeAgentConfigService } from './management/agent-config.ts'
import { modelTestProviders, runAgentModelTest } from './management/model-test.ts'
import { AGENT_HOST_PACKAGE, SELF_UPDATE_PROTOCOL_VERSION, checkAgentHostUpdate, type AgentHostSelfUpdateResult, type AgentHostUpdateCheckResult } from './management/self-update.ts'
import { STORAGE_USAGE_PROTOCOL_VERSION, type NodeStorageUsageSnapshot } from '@superagent-studio/contracts/storage-usage'
import { scanAgentHostStorageUsage } from './management/storage-usage.ts'
import { AgentAuthTerminalManager } from './management/auth-terminal.ts'
import { AGENT_AUTH_TERMINAL_VERSION, splitAgentAuthTerminalOutput, type AgentAuthTerminalEvent } from '@superagent-studio/contracts/agent-auth-terminal'
import { defaultLocalProviderCatalog } from '../providers/registry.ts'

export type HubLinkState = 'connecting' | 'connected' | 'reconnecting' | 'error'
export interface HubLinkStatus {
  readonly state: HubLinkState
  readonly connectedAt?: string
  readonly error?: string
}

export interface AgentHostHubConfig {
  readonly enabled?: boolean
  readonly endpointUrl: string
  readonly token: string
  readonly agentConfigAccess?: AgentConfigAccess
  readonly agentModelTestEnabled?: boolean
  readonly managementAccess?: ManagementAccess
  readonly projectManagementAccess?: ManagementAccess
}

interface RegistrationOptions {
  hub: AgentHostHubConfig
  nodeAgentConfig?: NodeAgentConfigService
  host: Omit<RemoteHostBridgeConfig, 'gateway' | 'lifecycle'>
  lifecycle: (action: 'start' | 'restart' | 'stop') => Promise<NodeLifecycleResult>
  selfUpdate?: (input: { version?: string; registry?: string }) => Promise<AgentHostSelfUpdateResult>
  bridges: Map<string, RemoteHostBridge>
  ownership: EndpointOwnership
  ledger: ExecutionLedgerStore
  local: ExecutionGateway
  accept: (command: ExecutionCommand) => Awaited<ReturnType<ExecutionGateway['dispatch']>>
  delays: readonly number[]
  onStatus?: (status: HubLinkStatus) => void
}

interface Attachment { channelId: string; clientId: string; secureController?: true }

export function registerHubHost(options: RegistrationOptions): () => Promise<void> {
  const { host, hub, ownership, bridges, delays } = options
  const load = () => ({ runningCount: host.runningCount?.(), maxConcurrentAttempts: host.maxConcurrentAttempts })
  const endpoint = new URL('/ws/execution-hub/node', hub.endpointUrl).toString()
  // The Hub registration and each forwarded project are separate authority domains.
  const limits = {
    defaults: hub.agentConfigAccess !== 'read',
    modelTest: hub.agentModelTestEnabled !== false,
  }
  const hubPreview = host.preview && withManagementAccess(host.preview, {
    ...limits, access: hub.managementAccess, secure: secureManagementEndpoint(endpoint),
    actor: managementActor(endpoint, hub.token, 'hub'),
  })
  const authTerminal = new AgentAuthTerminalManager(defaultLocalProviderCatalog)
  let stopped = false
  let registration: RemoteTransport | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let failures = 0
  let activeModelTest: Promise<AgentModelTestResult> | undefined
  let testConnection: AbortController | undefined
  const channels = new Set<RemoteTransport>()

  const sanitizeReason = (reason?: string) => {
    if (!reason) return undefined
    const cleaned = hub.token ? reason.replaceAll(hub.token, '[redacted]') : reason
    return cleaned.replace(/\s+/g, ' ').trim().slice(0, 160) || undefined
  }

  const disconnect = (reason?: string) => {
    registration = undefined
    clearInterval(heartbeat)
    for (const channel of channels) channel.close(4004, 'Hub disconnected')
    channels.clear()
    if (stopped || retry) return
    const safeReason = sanitizeReason(reason)
    options.onStatus?.({ state: 'reconnecting', ...(safeReason ? { error: safeReason } : {}) })
    retry = setTimeout(() => { retry = undefined; void connect() }, delays[Math.min(failures++, delays.length - 1)])
  }

  async function connect() {
    let transport: RemoteTransport | undefined
    options.onStatus?.({ state: failures > 0 ? 'reconnecting' : 'connecting' })
    try {
      const [providers, gitStatus] = await Promise.all([host.probeRuntime({ refresh: true }), host.probeGit?.()])
      if (stopped) return
      transport = await connectWebSocketTransport(endpoint, hub.token)
      if (stopped) return transport.close(1000, 'AgentHost stopped')
      registration = transport
      transport.onClose(() => { if (registration === transport) disconnect() })
      const peer = new JsonRpcPeer(transport)
      const configBinding = options.nodeAgentConfig && hub.agentConfigAccess
        ? bindHubAgentConfig(peer, options.nodeAgentConfig, hub.agentConfigAccess, endpoint, hub.token, providers.map(item => item.providerId))
        : undefined
      if (configBinding) transport.onClose(() => configBinding.close())
      const testController = new AbortController()
      testConnection = testController
      const modelTestReady = Promise.withResolvers<boolean>()
      const authenticationReady = Promise.withResolvers<boolean>()
      transport.onClose(() => {
        testController.abort()
        modelTestReady.resolve(false)
        authenticationReady.resolve(false)
        authTerminal.closeAll('AgentHost Hub connection closed')
      })
      const binaries = new Map(providers.filter(item => item.probe.state === 'available').map(({ providerId, binaryPath }) => [providerId, binaryPath]))
      const nodeAgentConfig = options.nodeAgentConfig
      const testProviders = hub.agentModelTestEnabled !== false && nodeAgentConfig
        ? modelTestProviders().filter(provider => !!binaries.get(provider.providerId)) : []
      if (nodeAgentConfig && testProviders.length > 0) peer.onRequest('node.agentModelTest.run', async (params, signal) => {
        const request = agentModelTestInput.safeParse(params)
        if (!request.success) return modelTestFailure('', 'invalidRequest')
        const { providerId } = request.data
        const negotiated = await modelTestReady.promise
        if (stopped || transport !== registration || !negotiated) {
          return modelTestFailure(providerId, 'forbidden')
        }
        if (signal.aborted || testController.signal.aborted) return modelTestFailure(providerId, 'cancelled')
        const binary = binaries.get(providerId)
        if (!binary || !testProviders.some(item => item.providerId === providerId)) return modelTestFailure(providerId, 'unsupportedProvider')
        if (activeModelTest || authTerminal.activeCount > 0) return modelTestFailure(providerId, 'busy')
        activeModelTest = runAgentModelTest(request.data, {
          binary, nodeId: host.nodeId,
          resolveNodeOptions: spec => nodeAgentConfig.resolve(spec)?.values,
        }, AbortSignal.any([signal, testController.signal]))
        try { return await activeModelTest }
        finally { activeModelTest = undefined }
      })
      const authProviders = authTerminal.capability(providers, new URL(hub.endpointUrl).protocol === 'wss:')
      if (authProviders) peer.onRequest<{ sessionId: string; providerId: string }, { sessionId: string; instructions: string }>(
        'node.agentAuthTerminal.start', async ({ sessionId, providerId }, signal) => {
          const negotiated = await authenticationReady.promise
          if (stopped || transport !== registration || !negotiated || signal.aborted) throw new Error('Authentication terminal is unavailable')
          if (activeModelTest) throw new Error('Agent is running a model test')
          const binary = binaries.get(providerId)
          if (!binary || !authProviders.providers.some(item => item.providerId === providerId)) {
            throw new Error('Agent does not advertise Manager authentication')
          }
          const abort = () => authTerminal.close(sessionId, 'Authentication start cancelled')
          signal.addEventListener('abort', abort, { once: true })
          try {
            const result = await authTerminal.start(sessionId, providerId, binary, event => {
              if (transport !== registration) return authTerminal.close(sessionId, 'Hub connection changed')
              try {
                const events: AgentAuthTerminalEvent[] = event.type === 'output'
                  ? splitAgentAuthTerminalOutput(event.data).map(data => ({ type: 'output', data }))
                  : [event]
                for (const item of events) {
                  peer.notify('node.agentAuthTerminal.event', { sessionId, ...item } satisfies { sessionId: string } & AgentAuthTerminalEvent)
                }
              } catch {
                authTerminal.close(sessionId, 'Authentication terminal transport failed')
              }
            })
            signal.throwIfAborted()
            return { sessionId, instructions: result.instructions }
          } catch (error) {
            authTerminal.close(sessionId, 'Authentication start cancelled')
            throw error
          } finally { signal.removeEventListener('abort', abort) }
        })
      peer.onNotification<{ sessionId: string; data: string }>('hub.agentAuthTerminal.input', message => {
        if (typeof message?.sessionId === 'string' && typeof message.data === 'string' && message.data.length <= 8192) {
          try { authTerminal.input(message.sessionId, message.data) } catch { /* stale or over-limit session */ }
        }
      })
      peer.onNotification<{ sessionId: string; cols: number; rows: number }>('hub.agentAuthTerminal.resize', message => {
        if (typeof message?.sessionId === 'string') {
          try { authTerminal.resize(message.sessionId, message.cols, message.rows) } catch { /* stale or invalid session */ }
        }
      })
      peer.onNotification<{ sessionId: string; reason?: string }>('hub.agentAuthTerminal.close', message => {
        if (typeof message?.sessionId === 'string') authTerminal.close(message.sessionId, message.reason)
      })
      peer.onRequest<{ action: 'start' | 'restart' | 'stop' }, NodeLifecycleResult>('node.lifecycle', ({ action }) => options.lifecycle(action))
      if (host.stateDir) {
        const nodeStateDir = host.stateDir
        peer.onRequest<unknown, NodeStorageUsageSnapshot>('node.storage.usage', () => scanAgentHostStorageUsage(nodeStateDir))
      }
      if (options.selfUpdate) {
        const applySelfUpdate = options.selfUpdate
        peer.onRequest<{ refresh?: boolean } | undefined, AgentHostUpdateCheckResult>('node.selfUpdate.check', params =>
          checkAgentHostUpdate({ currentVersion: host.agentHostVersion, refresh: params?.refresh === true }))
        peer.onRequest<{ version?: string; registry?: string } | undefined, AgentHostSelfUpdateResult>('node.selfUpdate.apply', params =>
          applySelfUpdate({
            ...(typeof params?.version === 'string' && params.version.trim() ? { version: params.version.trim() } : {}),
            ...(typeof params?.registry === 'string' && params.registry.trim() ? { registry: params.registry.trim() } : {}),
          }))
      }
      peer.onNotification<Attachment>('hub.attach', attachment => {
        if (attachment?.clientId && attachment.channelId && transport && transport === registration) {
          void attach(transport, attachment, providers)
        }
      })
      const { nodeId, nodeIncarnation, hostname, ip, platform, arch, agentHostVersion, stateDir } = host
      const ack = await peer.request<unknown, { version: number; managementPreviewVersion?: number; agentConfigVersion?: number; agentModelTestVersion?: number; agentAuthTerminalVersion?: number }>('hub.register', {
        version: 2, nodeId, nodeIncarnation, hostname, ...(ip ? { ip } : {}), platform, arch, agentHostVersion, stateDir, providers,
        ...load(),
        ...(hubPreview ? { managementPreviewVersion: MANAGEMENT_PREVIEW_VERSION } : {}),
        ...(gitStatus ? { gitStatus } : {}),
        ...(configBinding?.capability.providers.length ? { agentConfig: configBinding.capability } : {}),
        ...(testProviders.length ? { agentModelTest: { version: AGENT_MODEL_TEST_VERSION, providers: testProviders } } : {}),
        ...(authProviders ? { agentAuthTerminal: authProviders } : {}),
        ...(options.selfUpdate ? { selfUpdate: { version: SELF_UPDATE_PROTOCOL_VERSION, packageName: AGENT_HOST_PACKAGE } } : {}),
        ...(host.stateDir ? { storageUsage: { version: STORAGE_USAGE_PROTOCOL_VERSION } } : {}),
      }, 10_000)
      if (ack?.version !== 2) throw new Error('Unsupported Hub version')
      if (transport !== registration) return
      if (ack.managementPreviewVersion === MANAGEMENT_PREVIEW_VERSION) {
        hubPreview?.(peer, transport, { kind: 'hub', current: () => !stopped && transport === registration,
          allows: owner => ownership.belongsToHub(endpoint, owner) })
      }
      configBinding?.start(ack.agentConfigVersion)
      modelTestReady.resolve(ack.agentModelTestVersion === AGENT_MODEL_TEST_VERSION)
      authenticationReady.resolve(ack.agentAuthTerminalVersion === AGENT_AUTH_TERMINAL_VERSION)
      failures = 0
      options.onStatus?.({ state: 'connected', connectedAt: new Date().toISOString() })
      heartbeat = setInterval(() => {
        void peer.request('hub.ping', load(), 10_000).catch(() => {
          if (transport === registration) peer.close(4008, 'Hub heartbeat timeout')
        })
      }, 15_000)
      heartbeat.unref?.()
    } catch (error) {
      if (stopped || (transport && transport !== registration)) return
      const detail = sanitizeReason(error instanceof Error ? error.message : String(error))
      console.error('[agent-host] Hub 注册失败，将重试。请检查地址、执行器 Token 和 Studio 版本。')
      if (transport) {
        disconnect(detail)
        transport.close(4002, 'Registration failed')
      } else disconnect(detail)
    }
  }

  async function attach(parent: RemoteTransport, { channelId, clientId, secureController }: Attachment,
    providers: Awaited<ReturnType<RemoteHostBridgeConfig['probeRuntime']>>) {
    let channel: RemoteTransport | undefined
    try {
      const url = new URL('/ws/execution-hub/channel', endpoint)
      url.searchParams.set('nodeId', host.nodeId)
      url.searchParams.set('channelId', channelId)
      channel = await connectWebSocketTransport(url.toString(), hub.token)
      if (stopped || parent !== registration) return channel.close(4004, 'Registration changed')
      channels.add(channel)
      let route: string | undefined
      let bridge: RemoteHostBridge | undefined
      const gateway = createEndpointGateway({
        endpoint: () => route, nodeId: host.nodeId, ownership, ledger: options.ledger, local: options.local,
        ready: () => !!route && bridges.get(route) === bridge, accept: options.accept,
      })
      bridge = new RemoteHostBridge(channel, {
        ...host,
        // Only confirmBinding knows the pinned client, controller and project. Older
        // Hubs lacking evidence of a secure second hop cannot enable sensitive actions.
        preview: host.preview && hub.projectManagementAccess !== 'none' ? (peer, transport, scope) => {
          if (!route || !host.preview) return
          withManagementAccess(host.preview, {
            ...limits, access: hub.projectManagementAccess, actor: managementActor(route, hub.token),
            secure: secureManagementEndpoint(endpoint) && secureController === true,
          })?.(peer, transport, scope)
        } : undefined,
        gateway,
        ...(host.stateDir ? {
          removeWorkspace: createEndpointWorkspaceRemover({
            endpoint: () => route,
            ownership,
            ready: () => !!route && bridges.get(route) === bridge,
            stateDir: host.stateDir,
          }),
        } : {}),
      })
      channel.onClose(() => {
        channels.delete(channel!)
        if (route && bridges.get(route) === bridge) bridges.delete(route)
      })
      const ack = await bridge.connectHandshake(providers)
      if (!channels.has(channel) || parent !== registration) return
      if (!ack.accepted || !ack.owner) return bridge.close(4003, 'Missing controller owner')
      route = ownership.pinHub(endpoint, clientId, ack.owner)
      if (!route) return bridge.close(4003, 'Owner mismatch')
      const previous = bridges.get(route)
      bridges.set(route, bridge)
      previous?.close(4008, 'Controller reconnected')
      bridge.confirmBinding(ack.controlPlaneIncarnation, () => !stopped && parent === registration && !!route && bridges.get(route) === bridge)
    } catch {
      channel?.close(4002, 'Channel setup failed')
      if (registration === parent) console.error('[agent-host] Hub 执行通道握手失败。')
    }
  }

  void connect()
  return async () => {
    stopped = true
    clearTimeout(retry)
    testConnection?.abort()
    authTerminal.closeAll('AgentHost stopped')
    registration?.close(1000, 'AgentHost stopped')
    disconnect()
    await activeModelTest
  }
}
