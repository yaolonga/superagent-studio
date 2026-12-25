import type { DispatchTrace, TicketExecutionRoute, Trigger } from '@superagent-studio/core'
import type { ExecutorRouting, Settings } from '../../policy.ts'
import type { AgentProvider, RuntimeProbe } from '@superagent-studio/contracts/hosted'
import type { RemoteNodeRecord } from '@superagent-studio/contracts/remote-protocol'
import { agentConfigurations } from '@superagent-studio/agent-host/providers/configurations'
import { routeEligibility } from '@superagent-studio/contracts/eligibility'

type Target = ExecutorRouting['targets'][number]
type Address = Pick<TicketExecutionRoute, 'kind' | 'providerId' | 'nodeId'>
type LocalStatus = Pick<RuntimeProbe, 'state' | 'authentication'> & { defaultModel?: string }
type ProbeFailures = Map<string, 'probe-failed' | 'probe-timeout'>

interface InventoryHost {
  providers: AgentProvider[]
  refreshLocal(id: string): Promise<unknown>
  local(id: string): LocalStatus | undefined
  liveNode(id: string): RemoteNodeRecord | undefined
  runningNodes(): string[]
  hasImages(trigger: Trigger): boolean
}

const label = (text: unknown) => typeof text === 'string' ? text.trim().slice(0, 160) || undefined : undefined

/** Combines local discovery and live remote snapshots for the initial dispatch of a Ticket. */
export class RouteInventory {
  private readonly providers: Map<string, AgentProvider>

  constructor(private readonly host: InventoryHost) {
    this.providers = new Map(host.providers.map(provider => [provider.id, provider]))
  }

  hasImages(triggers: readonly Trigger[]): boolean { return triggers.some(trigger => this.host.hasImages(trigger)) }

  /** Bound this dispatch's wait, not the lifetime of probes shared with other requests. */
  async refresh(targets: Target[], signal: AbortSignal): Promise<ProbeFailures> {
    const ids = new Set(targets.flatMap(target => target.kind === 'hosted-agent' && target.nodeId === 'self'
      && this.providers.has(target.providerId) ? [target.providerId] : []))
    const failures: ProbeFailures = new Map()
    if (!ids.size) return failures
    const pending = new Set(ids)
    const probes = [...ids].map(async id => {
      try { await this.host.refreshLocal(id) }
      catch { if (pending.has(id)) failures.set(id, 'probe-failed') }
      finally { pending.delete(id) }
    })
    const { promise: cutoff, resolve: finish } = Promise.withResolvers<void>()
    const timer = setTimeout(finish, 3000)
    const onAbort = () => finish()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      signal.throwIfAborted()
      await Promise.race([Promise.all(probes), cutoff])
      signal.throwIfAborted()
      for (const id of pending) failures.set(id, 'probe-timeout')
      return failures
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      pending.clear()
    }
  }

  private probe(target: Address): { node?: RemoteNodeRecord; runtime?: LocalStatus; capabilities?: RuntimeProbe['capabilities'] } {
    const id = target.providerId ?? ''
    if (target.nodeId === 'self') return { runtime: this.host.local(id) }
    const node = target.nodeId && this.host.liveNode(target.nodeId)
    if (!node || !Array.isArray(node.providers)) return {}
    const registered = node.providers.find(provider => provider?.providerId === id)
    const runtime = registered?.probe
    return { node, runtime: runtime && { state: runtime.state, authentication: runtime.authentication, defaultModel: registered.defaultModel }, capabilities: runtime?.capabilities }
  }

  describe(target: Address, { executor }: Settings): Pick<TicketExecutionRoute, 'connection' | 'model' | 'nodeName'> {
    if (target.kind === 'embedded-dsh') return { connection: 'dsh-api', model: executor.model?.model }
    const id = target.providerId ?? ''
    const { node, runtime } = this.probe(target)
    const placement = target.nodeId === 'self' ? 'local' : 'remote'
    const configured = agentConfigurations.resolve(id, executor, placement)?.model
    return {
      nodeName: label(node?.hostname), connection: this.providers.get(id)?.connections[0],
      model: label(configured) ?? label(runtime?.defaultModel),
    }
  }

  candidates(targets: Target[], settings: Settings, requireImages: boolean, failures: ProbeFailures) {
    const entries: DispatchTrace['candidates'] = []
    const counts = new Map<string, number>()
    for (const id of this.host.runningNodes()) counts.set(id, (counts.get(id) ?? 0) + 1)
    const candidates = []
    for (const target of targets) {
      if (target.strategy.kind !== 'natural-language') continue
      const metadata = this.describe(target, settings)
      const nodeId = target.kind === 'embedded-dsh' ? 'self' : target.nodeId
      const base = {
        id: target.id, strategy: target.strategy.instruction, nodeId, nodeName: metadata.nodeName,
        model: metadata.model ?? null, profileRunningOnNode: counts.get(nodeId) ?? 0,
      }
      if (target.kind === 'embedded-dsh') {
        entries.push({ targetId: target.id, nodeId })
        candidates.push({ ...base, agent: 'DSH', health: 'built-in', capabilities: { toolBridges: ['dsh-tools'], images: ['local-file'] } })
        continue
      }
      const provider = this.providers.get(target.providerId)
      const { node, runtime, capabilities } = this.probe(target)
      const local = provider?.capabilities
      const caps = node ? capabilities : local
      const allowed = settings.executor.allowInternalSubagents ?? true
      const status = (nodeId === 'self' ? failures.get(target.providerId) : !node ? 'offline' : undefined)
        ?? routeEligibility(local, caps, runtime, allowed, requireImages)
      entries.push({ targetId: target.id, nodeId, providerId: target.providerId, ...(status === 'available' ? {} : { excluded: status }) })
      if (status !== 'available' || !provider || !local || !caps || !runtime) continue
      candidates.push({ ...base, agent: label(provider.title) ?? target.providerId, providerId: target.providerId,
        health: node ? 'online' : 'available', authentication: runtime.authentication === 'known-valid' ? 'known-valid' : 'unknown',
        nodeRunning: node?.runningCount ?? null,
        nodeCapacity: node?.maxConcurrentAttempts ?? null,
        capabilities: {
          inputModes: local.inputModes.filter(mode => caps.inputModes.includes(mode)),
          resume: local.resume.filter(mode => caps.resume.includes(mode)),
          images: local.images.filter(mode => caps.images.includes(mode)),
          toolBridges: local.toolBridges.filter(bridge => caps.toolBridges.includes(bridge)),
          subagents: allowed ? caps.subagents : 'disabled',
          cancellation: caps.cancellation,
        } })
    }
    return { entries, candidates }
  }
}
