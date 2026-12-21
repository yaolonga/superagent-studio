import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AgentDefaultField, AgentDefaultValues } from '../../../shared/agent-defaults.js'
import type { NodeAgentConfigCapability, NodeAgentConfigFailure } from '../../../shared/node-agent-config.js'
import type { ExecutionHub } from './hub.js'
import { HubNodeRpcError } from './node-rpc.js'

const providerPattern = /^[a-z0-9][a-z0-9-]{0,31}$/
const fieldPattern = /^(?!constructor$|prototype$)[a-z][a-zA-Z0-9]{0,47}$/
const operationPattern = /^[a-zA-Z0-9_-]{8,80}$/
export const configRevisionPattern = /^[a-f0-9-]{36}:(?:0|[1-9]\d{0,14})$/
const maxBytes = 64 * 1024
const record = (input: unknown): input is Record<string, unknown> => !!input && typeof input === 'object' && !Array.isArray(input)
const match = (input: unknown, pattern: RegExp): input is string => typeof input === 'string' && pattern.test(input)
const text = (input: unknown, size: number): input is string => typeof input === 'string' && input.length <= size && !/[\x00-\x1f\x7f]/.test(input)
const positiveInt = (input: unknown): input is number => typeof input === 'number' && Number.isSafeInteger(input) && input > 0
const modelPattern = /^(?![a-z]:\/|.*:\/\/)[a-z0-9][a-z0-9._:/@+~-]{0,199}$/i
const authStates = ['known-valid', 'required', 'unknown']

export class HubAgentConfigError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

export function readAgentConfigCapability(input: unknown, providerIds: string[]): NodeAgentConfigCapability | undefined {
  if (!record(input) || input.version !== 1 || (input.access !== 'read' && input.access !== 'manage')
    || !Array.isArray(input.providers) || input.providers.length > 32) return undefined
  const providers = [...new Set(input.providers.filter(id => match(id, providerPattern) && providerIds.includes(id)))]
  return providers.length ? { version: 1, access: input.access, providers } : undefined
}

function values(input: unknown): AgentDefaultValues | undefined {
  if (!record(input)) return undefined
  const entries = Object.entries(input)
  if (entries.length > 32 || entries.some(([key, value]) => !fieldPattern.test(key)
    || !(text(value, 200) || typeof value === 'boolean' || Number.isSafeInteger(value)))) return undefined
  return Object.fromEntries(entries) as AgentDefaultValues
}

function fields(input: unknown): AgentDefaultField[] | undefined {
  if (!Array.isArray(input) || input.length === 0 || input.length > 32) return undefined
  const result: AgentDefaultField[] = []
  for (const item of input) {
    if (!record(item) || !match(item.key, fieldPattern) || !text(item.label, 120) || !item.label
      || result.some(field => field.key === item.key)) return undefined
    const base = { key: item.key, label: item.label, ...(text(item.hint, 400) ? { hint: item.hint } : {}) }
    if (item.kind === 'model' || item.kind === 'boolean') result.push({ ...base, kind: item.kind })
    else if (item.kind === 'integer' && typeof item.min === 'number' && typeof item.max === 'number'
      && Number.isSafeInteger(item.min) && Number.isSafeInteger(item.max) && item.min <= item.max) {
      result.push({ ...base, kind: 'integer', min: item.min, max: item.max })
    } else if (item.kind === 'select' && Array.isArray(item.options) && item.options.length <= 64) {
      const options: { value: string; label: string }[] = []
      for (const option of item.options) {
        if (!record(option) || !text(option.value, 200) || !option.value || !text(option.label, 120) || !option.label
          || options.some(existing => existing.value === option.value)) return undefined
        options.push({ value: option.value, label: option.label })
      }
      result.push({ ...base, kind: 'select', options })
    } else return undefined
  }
  return result
}

function filteredModelChoices(input: unknown, schemaFields: AgentDefaultField[]) {
  if (!Array.isArray(input) || input.length > 102) return []
  const selected = new Set<string>()
  return input.flatMap(item => {
    if (!record(item) || !match(item.model, modelPattern) || !record(item.fields) || selected.has(item.model)) return []
    selected.add(item.model)
    const declared = item.fields
    const fields = Object.fromEntries(schemaFields.flatMap(field => {
      const choices = declared[field.key]
      if (field.kind !== 'select' || !Array.isArray(choices) || choices.length > 64) return []
      return [[field.key, field.options.map(option => option.value).filter(value => choices.includes(value))]]
    }))
    return Object.keys(fields).length ? [{ model: item.model, fields }] : []
  })
}

function snapshot(input: unknown, providerId: string) {
  if (!record(input) || input.providerId !== providerId || !positiveInt(input.schemaVersion)
    || !match(input.revision, configRevisionPattern)) return undefined
  const saved = values(input.values)
  if (!saved) return undefined
  return { providerId, schemaVersion: input.schemaVersion, revision: input.revision, values: saved,
    ...(text(input.updatedAt, 40) && Number.isFinite(Date.parse(input.updatedAt)) ? { updatedAt: input.updatedAt } : {}),
  }
}

const failureMessages = {
  invalidRequest: '节点拒绝了无效的配置请求。', unsupportedProvider: '这个节点暂不支持管理该智能体。',
  schemaMismatch: '配置字段版本已变化，请重新读取。', revisionConflict: '配置已在另一处修改，请重新读取后保存。',
  operationConflict: '操作编号已使用，请重新读取配置。', invalidField: '节点不支持其中的字段或选项。',
  policyDenied: '该选项超出执行节点允许的范围。', storeChanged: '节点配置存储已更换，请重新读取。',
  forbidden: '此连接无权执行该配置操作。', unavailable: '暂时无法访问节点配置。',
} as const

function failure(input: unknown): NodeAgentConfigFailure | undefined {
  if (!record(input) || typeof input.code !== 'string' || !Object.hasOwn(failureMessages, input.code)) return undefined
  const code = input.code as keyof typeof failureMessages
  return { code, message: failureMessages[code],
    ...(match(input.field, fieldPattern) ? { field: input.field } : {}),
    ...(match(input.revision, configRevisionPattern) ? { revision: input.revision } : {}),
  }
}

function readReply(input: unknown, providerId: string, operationId: string | undefined, allowUnknown: boolean) {
  const invalid = () => new HubAgentConfigError(502, 'invalidReply', '节点返回了无效的配置响应。')
  if (!record(input)) throw invalid()
  if (input.ok === false) {
    const error = failure(input.error)
    if (!error) throw invalid()
    const status = error.code === 'forbidden' ? 403 : error.code === 'storeChanged' ? 409 : error.code === 'unavailable' ? 503 : 400
    throw new HubAgentConfigError(status, error.code, error.message)
  }
  if (input.ok !== true || !record(input.result)) throw invalid()
  const data = input.result
  if (operationId !== undefined) {
    if (data.operationId !== operationId) throw invalid()
    if (data.status === 'applied') {
      const applied = snapshot(data.snapshot, providerId)
      if (!applied || data.revision !== applied.revision) throw invalid()
      return { status: 'applied', operationId, revision: applied.revision, snapshot: applied }
    }
    if (data.status === 'rejected') {
      const error = failure(data.error)
      if (error) return { status: 'rejected', operationId, error }
    }
    if (data.status === 'unknown' && allowUnknown) return { status: 'unknown', operationId }
    throw invalid()
  }
  const saved = snapshot(data.snapshot, providerId)
  const schemaFields = record(data.schema) ? fields(data.schema.fields) : undefined
  const effective = values(data.effective)
  if (!saved || !schemaFields || !effective || !Array.isArray(data.models) || data.models.length > 100
    || !data.models.every(model => match(model, modelPattern))
    || typeof data.authentication !== 'string' || !authStates.includes(data.authentication)) throw invalid()
  const keys = new Set(schemaFields.map(field => field.key))
  if ([...Object.keys(saved.values), ...Object.keys(effective)].some(key => !keys.has(key))) throw invalid()
  const modelChoices = filteredModelChoices(data.modelChoices, schemaFields)
  return { snapshot: saved, schema: { fields: schemaFields }, effective, models: data.models, authentication: data.authentication,
    ...(match(data.nativeDefaultModel, modelPattern) ? { nativeDefaultModel: data.nativeDefaultModel } : {}),
    ...(modelChoices.length ? { modelChoices } : {}),
  }
}

type RouteContext = { readBody(req: IncomingMessage, limit?: number): Promise<unknown>; json(res: ServerResponse, status: number, value: unknown): void; managerAuthorized?: boolean }

export function routeHubAgentConfig(req: IncomingMessage, res: ServerResponse, url: URL, hub: ExecutionHub, context: RouteContext) {
  const route = /^\/api\/execution-hub\/nodes\/([^/]+)\/agents\/([a-z0-9][a-z0-9-]{0,31})\/config(?:\/operations\/([a-zA-Z0-9_-]{8,80}))?$/.exec(url.pathname)
  if (!route || (req.method !== 'GET' && (req.method !== 'PUT' || route[3]))) return false
  res.setHeader('cache-control', 'no-store')
  if (!context.managerAuthorized) {
    context.json(res, 401, { code: 'unauthorized', error: '请先登录 SuperAgent Studio。' })
    return true
  }
  const run = async () => {
    const [, node, providerId, queryOperation] = route
    const executorId = url.searchParams.get('executorClientId')
    const bad = () => new HubAgentConfigError(400, 'invalidRequest', '配置请求格式无效。')
    try {
      if (!executorId || executorId.length > 160) throw bad()
      const nodeId = decodeURIComponent(node!)
      const params: Record<string, unknown> = { providerId }
      let operationId = queryOperation
      let method: 'get' | 'apply' | 'getOperation' = queryOperation ? 'getOperation' : 'get'
      if (queryOperation) {
        const baseRevision = url.searchParams.get('baseRevision')
        if (!match(baseRevision, configRevisionPattern)) throw bad()
        Object.assign(params, { operationId, baseRevision })
      } else if (req.method === 'PUT') {
        method = 'apply'
        if (!req.headers['content-type']?.startsWith('application/json')) throw bad()
        const body = await context.readBody(req, maxBytes).catch(() => { throw bad() })
        if (!record(body) || !record(body.patch) || !match(body.operationId, operationPattern)
          || !match(body.baseRevision, configRevisionPattern) || !positiveInt(body.schemaVersion)) throw bad()
        const set = values(body.patch.set)
        const unset = body.patch.unset
        if (!set || !Array.isArray(unset) || unset.length + Object.keys(set).length > 32 || !unset.every(key => match(key, fieldPattern))) throw bad()
        operationId = body.operationId
        Object.assign(params, { operationId, schemaVersion: body.schemaVersion, baseRevision: body.baseRevision, patch: { set, unset } })
      }
      const reply = await hub.agentConfigRequest(nodeId, executorId, providerId!, method, params)
      context.json(res, 200, readReply(reply, providerId!, operationId, method === 'getOperation'))
    } catch (error) {
      if (error instanceof HubNodeRpcError) {
        context.json(res, error.code === 'invalidReply' ? 502 : 503, { code: error.code, error: error.message })
      } else {
        const failure = error instanceof HubAgentConfigError ? error : bad()
        context.json(res, failure.status, { code: failure.code, error: failure.message })
      }
    }
    return true
  }
  return run()
}
