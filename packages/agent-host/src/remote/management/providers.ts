/** Both the local management page and the remote registration use the node's own discovery. */
import { DefaultAgentRegistry } from '../../agent-registry.ts'
import type { AgentRuntime, AttemptRef, StartSpec } from '@superagent-studio/contracts/hosted'
import type { RemoteProviderSnapshot, RuntimeProbeParams } from '@superagent-studio/contracts/remote-protocol'
import { defaultLocalProviderCatalog, type LocalProviderCatalog } from '../../providers/registry.ts'
import { ProviderRuntimeInventory } from '../../providers/runtime-inventory.ts'
import { parseRuntimeOptions } from '@superagent-studio/contracts/agent-defaults'
import type { LocalProviderStatus } from '../../providers/shared/registration.ts'
import type { NodeAgentConfigService } from './agent-config.ts'
import { DEFAULT_NODE_GIT_POLICY, type NodeGitPolicy } from '@superagent-studio/contracts/git-policy'
import { inspectManagedCli } from './cli-installer.ts'
import { createNodeGitStatusProbe, probeNodeGitStatus } from './git-status.ts'
import { summarizeAgentModelProvider, syncAgentHostManagedHomes } from './provider-model-config.ts'

export function bindProviders(
  stateDir: string,
  catalog: LocalProviderCatalog,
  gitPolicy: NodeGitPolicy = DEFAULT_NODE_GIT_POLICY,
  environmentForAttempt?: (ref: AttemptRef) => Record<string, string | undefined>,
) {
  const registry = new DefaultAgentRegistry()
  const host = {
    stateDir,
    gitPolicy,
    toolsForTicket: () => [],
    environmentForTicket: () => ({}),
    ...(environmentForAttempt ? { environmentForAttempt } : {}),
  }
  for (const provider of catalog.list()) registry.register(provider.createAdapter(host))
  const descriptors = registry.list()
  return { registry, descriptors, inventory: new ProviderRuntimeInventory(catalog, descriptors, { stateDir }) }
}

/** Share the installed CLI and capabilities with operators; diagnostic text and settings stay on the node. */
function managementStatus(runtime: LocalProviderStatus, stateDir: string) {
  const available = runtime.state === 'available' && !!runtime.binaryPath
  const reg = defaultLocalProviderCatalog.get(runtime.id)
  const managed = inspectManagedCli(stateDir, runtime.id)
  const providerConfig = summarizeAgentModelProvider(stateDir, runtime.id)
  const modelSlugs: string[] = []
  const seenModels = new Set<string>()
  const pushModel = (slug?: string) => {
    const clean = slug?.trim()
    if (!clean || seenModels.has(clean)) return
    seenModels.add(clean)
    modelSlugs.push(clean)
  }
  pushModel(runtime.defaultModel)
  for (const item of runtime.models ?? []) pushModel(item.slug)
  if (providerConfig.mode === 'provider') {
    pushModel(providerConfig.effectiveModel)
    for (const slug of providerConfig.effectiveModels ?? []) pushModel(slug)
  }
  const providerConfigView = providerConfig.supported
    ? {
        supported: true,
        mode: providerConfig.mode,
        ...(providerConfig.providerName ? { providerName: providerConfig.providerName } : {}),
        ...(providerConfig.model ? { model: providerConfig.model } : {}),
      }
    : undefined
  return {
    id: runtime.id, title: runtime.title, available, checkedAt: runtime.checkedAt, source: runtime.source,
    authentication: runtime.authentication,
    ...(runtime.binaryPath ? { binary: runtime.binaryPath } : {}),
    ...(runtime.binaryVersion ? { version: runtime.binaryVersion } : {}),
    ...(runtime.defaultModel ? { defaultModel: runtime.defaultModel } : {}),
    ...(modelSlugs.length ? { modelCount: modelSlugs.length, models: modelSlugs } : {}),
    installable: managed.installable,
    ...(managed.npmPackage ? { npmPackage: managed.npmPackage } : {}),
    ...(managed.installHint ? { installHint: managed.installHint } : {}),
    managedInstalled: managed.managedInstalled,
    ...(managed.managedVersion ? { managedVersion: managed.managedVersion } : {}),
    ...(managed.managedBinary ? { managedBinary: managed.managedBinary } : {}),
    ...(managed.installScope ? { installScope: managed.installScope } : {}),
    ...(managed.installPrefix ? { installPrefix: managed.installPrefix } : {}),
    ...(reg?.configuration?.remoteDefaults?.length ? { configurable: true } : {}),
    ...(reg?.authenticationTerminal ? { authSupported: true } : {}),
    ...(reg?.modelTest ? { modelTestSupported: true } : {}),
    ...(providerConfigView ? { providerConfig: providerConfigView } : {}),
    ...(available ? { connection: runtime.connection, capabilities: runtime.capabilities }
      : { error: runtime.state === 'missing' ? '未找到 CLI' : 'CLI 检测失败' }),
  }
}

export async function discoverAgentHostProviders(stateDir: string, gitPolicy?: NodeGitPolicy) {
  syncAgentHostManagedHomes(stateDir)
  const { inventory } = bindProviders(stateDir, defaultLocalProviderCatalog, gitPolicy)
  const [runtimes, gitStatus] = await Promise.all([inventory.list(), probeNodeGitStatus(gitPolicy)])
  return { gitStatus, providers: runtimes.map(runtime => managementStatus(runtime, stateDir)) }
}

/** Only settings exposed by the control plane may cross this boundary. CLI commands belong to the node. */
export function assertRemoteProviderOptions(spec: Pick<StartSpec, 'target' | 'runtimeOptions'>, catalog: LocalProviderCatalog = defaultLocalProviderCatalog): void {
  const provider = catalog.get(spec.target.providerId)
  if (!provider || !parseRuntimeOptions(provider.configuration, spec.runtimeOptions)) {
    throw new Error('CONFIG_MISMATCH: unsupported remote provider options. Configure the CLI on the AgentHost.')
  }
}

/** Register trusted adapters once. Refresh the executable bindings atomically after each scan. */
export function createRemoteProviders(
  nodeId: string,
  stateDir: string,
  catalog = defaultLocalProviderCatalog,
  gitPolicy: NodeGitPolicy = DEFAULT_NODE_GIT_POLICY,
  environmentForAttempt?: (ref: AttemptRef) => Record<string, string | undefined>,
) {
  const { registry, descriptors: registered, inventory } = bindProviders(stateDir, catalog, gitPolicy, environmentForAttempt)
  const probeGit = createNodeGitStatusProbe(gitPolicy)
  const descriptors = new Map(registered.map(provider => [provider.id, provider]))
  let binaries = new Map<string, string>()

  const resolveRuntime = (id: string, { target: { providerId }, nodeRuntimeConfig }: StartSpec): AgentRuntime | undefined => {
    const connection = descriptors.get(providerId)?.connections[0]
    const installationRef = binaries.get(providerId)
    if (!connection || !installationRef) return undefined
    return { id, nodeId, providerId, connection, installationRef,
      configRevision: nodeRuntimeConfig?.revision ?? 'remote-default', options: nodeRuntimeConfig?.values ?? {},
    }
  }

  const scan = async (): Promise<RemoteProviderSnapshot[]> => {
    syncAgentHostManagedHomes(stateDir)
    const providers = await inventory.list(true)
    const next = new Map<string, string>()
    const snapshots: RemoteProviderSnapshot[] = []
    for (const status of providers) {
      const descriptor = descriptors.get(status.id)
      const { binaryPath, homeDir, defaultModel, defaultEffort, models, configuration } = status
      if (status.state !== 'available' || !binaryPath || !descriptor?.capabilities) continue
      const { adapterVersion, capabilities } = descriptor
      next.set(status.id, binaryPath)
      snapshots.push({
        providerId: status.id, adapterVersion, binaryPath, source: status.source,
        ...(homeDir ? { homeDir } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
        ...(models?.length ? { models: [...models] } : {}),
        ...(configuration ? { configuration } : {}),
        probe: {
          runtimeId: catalog.get(status.id)?.discovery?.advertisedRuntimeId ?? `${status.id}-default`,
          state: 'available', adapterVersion, capabilities, checkedAt: status.checkedAt,
          ...(status.binaryVersion ? { binaryVersion: status.binaryVersion } : {}),
          configDigest: 'remote-default', authentication: status.authentication,
        },
      })
    }
    binaries = next
    return snapshots
  }

  // The listener, outbound clients and Hub can all start their handshakes together.
  let pending: Promise<RemoteProviderSnapshot[]> | undefined
  const probeRuntime = async ({ providerId }: RuntimeProbeParams = {}) => {
    const snapshots = await (pending ??= scan().finally(() => { pending = undefined }))
    return providerId ? snapshots.filter(snapshot => snapshot.providerId === providerId) : snapshots
  }
  return { registry, resolveRuntime, probeRuntime, probeGit, registrations: () => inventory.registrations(), status: (id: string) => inventory.status(id),
    assertOptions: (spec: Pick<StartSpec, 'target' | 'runtimeOptions'>) => assertRemoteProviderOptions(spec, catalog),
  }
}
