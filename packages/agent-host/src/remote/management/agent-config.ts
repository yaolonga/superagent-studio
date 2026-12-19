import type { DatabaseSync } from 'node:sqlite'
import type { AttemptRef, StartSpec } from '@superagent-studio/contracts/hosted'
import type { LocalProviderCatalog } from '../../providers/registry.ts'
import { parseRuntimeOptions, portableModel, type AgentExecutionConfiguration, type AgentOptionValues, type NodeAgentConfigField } from '@superagent-studio/contracts/agent-defaults'
import type { ProviderRuntimeStatus } from '../../providers/shared/discovery.ts'
import {
  agentConfigValues, configApplyParams, configOperationParams, configReadParams, NodeAgentConfigError,
  type NodeAgentConfigForm, type NodeAgentPolicies,
} from './agent-config-protocol.ts'
import type { NodeAgentConfigStore } from './agent-config-store.ts'

/** Validates and applies node-owned defaults for one registered CLI at a time. */
export class NodeAgentConfigService {
  constructor(
    private readonly store: NodeAgentConfigStore,
    private readonly catalog: LocalProviderCatalog,
    private readonly policies: NodeAgentPolicies = {},
    private readonly status?: (providerId: string) => ProviderRuntimeStatus | undefined,
  ) {}

  supports(providerId: string) { return !!this.catalog.get(providerId)?.configuration?.remoteDefaults?.length }
  revision(providerId: string) { return this.store.revision(providerId) }

  get(input: unknown, status?: ProviderRuntimeStatus): NodeAgentConfigForm {
    const request = configReadParams.safeParse(input)
    if (!request.success) throw new NodeAgentConfigError('invalidRequest')
    const { providerId } = request.data
    const definition = this.definition(providerId)
    const snapshot = this.store.read(providerId, definition.snapshotVersion)
    const runtime = status ?? this.status?.(providerId)
    const fields = definition.remoteDefaults!.map(field => {
      const allowed = this.policies[providerId]?.[field.key]
      return field.kind === 'select' && allowed ? { ...field, options: field.options.filter(option => allowed.includes(option.value)) } : field
    })
    const effective: AgentOptionValues = {}
    for (const { key } of fields) {
      const value = snapshot.values[key] ?? definition.defaults[key]
      if (value !== undefined && value !== '') effective[key] = value
    }
    const nativeDefaultModel = portableModel.safeParse(runtime?.defaultModel).data
    if (fields.some(field => field.key === 'model') && !effective.model && nativeDefaultModel) {
      effective.model = nativeDefaultModel
    }
    const models = [...new Set((runtime?.models ?? []).map(model => model.slug)
      .filter(model => portableModel.safeParse(model).success))].slice(0, 100)
    const visibleModels = new Set([...models, nativeDefaultModel, snapshot.values.model])
    const modelChoices = (runtime?.models ?? []).filter(model => visibleModels.has(model.slug)).slice(0, 102).flatMap(model => {
      const choices = Object.fromEntries(fields.flatMap(field => {
        const options = advertisedChoices(field, model)
        return options ? [[field.key, options]] : []
      }))
      return Object.keys(choices).length ? [{ model: model.slug, fields: choices }] : []
    })
    return { schema: { fields }, snapshot, effective, models, nativeDefaultModel,
      ...(modelChoices.length ? { modelChoices } : {}), authentication: runtime?.authentication ?? 'unknown' }
  }

  apply(source: string, input: unknown, status?: ProviderRuntimeStatus) {
    const request = configApplyParams.safeParse(input)
    if (!request.success) throw new NodeAgentConfigError('invalidRequest')
    const { providerId, schemaVersion, patch } = request.data
    const definition = this.definition(providerId)
    const set = Object.keys(patch.set)
    if (set.length + patch.unset.length === 0 || set.length + patch.unset.length > 32
      || new Set([...set, ...patch.unset]).size !== set.length + patch.unset.length) throw new NodeAgentConfigError('invalidRequest')
    return this.store.apply(source, request.data, (revision, updatedAt) => {
      if (schemaVersion !== definition.snapshotVersion) throw new NodeAgentConfigError('schemaMismatch')
      const keys = new Set(definition.remoteDefaults!.map(field => field.key))
      for (const key of [...set, ...patch.unset]) {
        if (!keys.has(key)) throw new NodeAgentConfigError('invalidField', { field: key })
      }
      const existing = this.store.read(providerId, schemaVersion)
      const values = { ...existing.values, ...patch.set }
      for (const key of patch.unset) delete values[key]
      const validation = definition.snapshotValues.strict().safeParse(values)
      if (!validation.success) throw new NodeAgentConfigError('invalidField', { field: String(validation.error.issues[0]?.path[0] ?? '') })
      assertAvailableChoices(definition, values, status ?? this.status?.(providerId))
      this.assertPolicy(providerId, { ...definition.defaults, ...values })
      return { providerId, schemaVersion, revision, values, updatedAt }
    })
  }

  operation(source: string, input: unknown) {
    const request = configOperationParams.safeParse(input)
    if (!request.success) throw new NodeAgentConfigError('invalidRequest')
    const { providerId, operationId, baseRevision } = request.data
    this.definition(providerId)
    return this.store.operation(source, providerId, operationId, baseRevision)
  }

  /** Existing or native-resumed sessions retain their options, but current node policy still applies. */
  resolve(spec: StartSpec, prior?: StartSpec['nodeRuntimeConfig']): StartSpec['nodeRuntimeConfig'] {
    const { providerId } = spec.target
    const definition = this.catalog.get(providerId)?.configuration
    const fallback = parseRuntimeOptions(definition, spec.runtimeOptions)
    const explicit = spec.nodeOptionOverrides
    const overrides = agentConfigValues.safeParse(explicit?.values)
    if (!fallback || (explicit && (explicit.version !== 1 || !overrides.success))) {
      throw new NodeAgentConfigError('invalidField')
    }
    const snapshot = explicit && !prior && definition?.remoteDefaults?.length
      ? this.store.read(providerId, definition.snapshotVersion) : undefined
    const input = prior?.values ?? (overrides.success ? { ...snapshot?.values, ...overrides.data } : fallback)
    const parsedInput = parseRuntimeOptions(definition, input)
    const parsed = agentConfigValues.safeParse(parsedInput)
    if (!parsed.success) throw new NodeAgentConfigError('invalidField')
    const values = { ...definition?.defaults, ...parsed.data }
    if (snapshot && definition) {
      const managed = Object.fromEntries(definition.remoteDefaults!.flatMap(({ key }) =>
        values[key] === undefined || values[key] === '' ? [] : [[key, values[key]]]))
      const validation = definition.snapshotValues.strict().safeParse(managed)
      if (!validation.success) throw new NodeAgentConfigError('invalidField', { field: String(validation.error.issues[0]?.path[0] ?? '') })
      assertAvailableChoices(definition, managed, this.status?.(providerId))
    }
    this.assertPolicy(providerId, values)
    return { revision: prior?.revision ?? snapshot?.revision ?? 'remote-default', values }
  }

  private definition(providerId: string): AgentExecutionConfiguration {
    const definition = this.catalog.get(providerId)?.configuration
    if (!definition?.remoteDefaults?.length) throw new NodeAgentConfigError('unsupportedProvider')
    return definition
  }

  private assertPolicy(providerId: string, values: AgentOptionValues) {
    for (const [field, allowed] of Object.entries(this.policies[providerId] ?? {})) {
      const value = values[field]
      if (value === undefined || !allowed.includes(value)) throw new NodeAgentConfigError('policyDenied', { field })
    }
  }
}

function advertisedChoices(field: NodeAgentConfigField, model: NonNullable<ProviderRuntimeStatus['models']>[number] | undefined) {
  if (field.kind !== 'select' || !field.choicesFromModel) return undefined
  const advertised = model?.[field.choicesFromModel]
  return advertised?.length ? field.options.map(option => option.value).filter(value => advertised.includes(value)) : undefined
}

function assertAvailableChoices(definition: AgentExecutionConfiguration, values: AgentOptionValues, runtime?: ProviderRuntimeStatus) {
  const model = runtime?.models?.find(item => item.slug === (values.model || runtime.defaultModel))
  for (const field of definition.remoteDefaults ?? []) {
    const value = values[field.key]
    if (field.kind !== 'select' || value === undefined) continue
    const advertised = advertisedChoices(field, model)
    if (!field.options.some(option => option.value === value) || (advertised && !advertised.some(option => option === value))) {
      throw new NodeAgentConfigError('invalidField', { field: field.key })
    }
  }
}

/** A native resume may reuse settings only for the same Ticket, controller and native session.
 * A reopened Ticket can have a new Assignment and Run while retaining its conversation. */
export function priorNodeRuntimeConfig(db: DatabaseSync, ref: AttemptRef, spec: StartSpec): StartSpec['nodeRuntimeConfig'] {
  if (spec.continuity.kind !== 'resume') return undefined
  const { conversation } = spec.continuity
  const { providerId, nodeId, runtimeId } = spec.target
  if (conversation.providerId !== providerId || conversation.nodeId !== nodeId || conversation.runtimeId !== runtimeId) return undefined
  const threadId = conversation.nativeThreadId
  const sessionId = conversation.nativeSessionId
  if (!threadId && !sessionId) return undefined
  const row = db.prepare(`SELECT start_spec_json FROM execution_attempt
    WHERE ticket_id = ? AND profile_id = ? AND controller_id = ? AND node_id = ?
      AND fence < ? AND start_spec_json IS NOT NULL
      AND start_spec_json ->> '$.target.providerId' = ? AND start_spec_json ->> '$.target.runtimeId' = ?
      AND observation_json ->> '$.conversation.key' = ?
      AND (? IS NULL OR observation_json ->> '$.conversation.nativeThreadId' = ?)
      AND (? IS NULL OR observation_json ->> '$.conversation.nativeSessionId' = ?)
    ORDER BY fence DESC LIMIT 1`).get(
    ref.scope.ticketId, ref.scope.profileId, ref.scope.controllerId ?? '', nodeId,
    ref.fence, providerId, runtimeId, conversation.key, threadId ?? null, threadId ?? null, sessionId ?? null, sessionId ?? null,
  )
  if (!row) return undefined
  const saved = JSON.parse(String(row.start_spec_json)) as StartSpec
  if (saved.nodeRuntimeConfig) return saved.nodeRuntimeConfig
  const legacy = agentConfigValues.safeParse(saved.runtimeOptions ?? {})
  return legacy.success ? { revision: 'remote-default', values: legacy.data } : undefined
}
