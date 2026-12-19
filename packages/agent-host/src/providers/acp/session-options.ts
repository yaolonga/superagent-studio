/** Model selection scoped to the live ACP session. Never guess vendor flags or change global settings. */
import { z } from 'zod'
import { portableModel, type AgentExecutionConfiguration } from '@superagent-studio/contracts/agent-defaults'
import type { AcpCliProvider, AcpLaunch, AcpSessionMetadata } from './catalog.ts'
import type { AcpTransport } from './transport.ts'

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const profileSchema = z.strictObject({ model: z.union([portableModel.unwrap(), z.literal('')]).optional() })
const capabilities = { model: true, sandbox: [], approvalMode: [] } as const

function modelOption(result: unknown) {
  if (!record(result) || !Array.isArray(result.configOptions)) return
  const candidates = result.configOptions.filter(record).filter(option => option.type === 'select'
    && (option.category === 'model' || (!option.category && option.id === 'model')))
  const field = candidates.length === 1 ? candidates[0] : undefined
  if (!field || typeof field.id !== 'string' || !field.id || field.id.length > 128 || !Array.isArray(field.options)) return
  const models = new Map<string, { slug: string; displayName?: string }>()
  const add = (entry: unknown) => {
    if (!record(entry) || models.size >= 1000) return
    const slug = portableModel.safeParse(entry.value).data
    if (!slug) return
    const name = typeof entry.name === 'string' && !/[\x00-\x1f\x7f]/.test(entry.name) && entry.name.slice(0, 160)
    models.set(slug, { slug, ...(name ? { displayName: name } : {}) })
  }
  for (const entry of field.options) {
    if (record(entry) && Array.isArray(entry.options)) entry.options.forEach(add)
    else add(entry)
  }
  return { id: field.id, current: portableModel.safeParse(field.currentValue).data, models }
}

export function sessionModelMetadata(result: unknown): AcpSessionMetadata {
  const field = modelOption(result)
  if (!field) return {}
  return { configuration: capabilities, models: [...field.models.values()].slice(0, 200), defaultModel: field.current }
}

export async function selectSessionModel(rpc: Pick<AcpTransport, 'request'>, sessionId: string, result: unknown, model: string) {
  const field = modelOption(result)
  if (!field) return false
  if (field.current === model) return true
  if (!field.models.has(model)) return false
  const applied = modelOption(await rpc.request('session/set_config_option', { sessionId, configId: field.id, value: model }))
  return applied?.id === field.id && applied.current === model
}

/** Only opt in clients with session model support. Discovery must never issue a prompt. */
export function sessionCli<const Cli extends AcpCliProvider>(cli: Cli, login?: { args: string[]; instructions: string }) {
  const executionConfiguration = {
    providerId: cli.id as Cli['id'], settingsKey: cli.id as Cli['id'], snapshotVersion: 1,
    profileSchema, snapshotValues: z.strictObject({ model: portableModel }), defaults: {}, cliConfiguration: capabilities,
    editor: { rows: [[{ kind: 'model-text', key: 'model', label: 'sessionModel', hint: 'sessionModelHint',
      defaultNote: 'sessionDefaultModel', placeholder: 'model-id' }]] },
    remoteDefaults: [{ key: 'model', kind: 'model', label: '默认模型', hint: '留空沿用 CLI 默认模型。指定模型需由当前会话确认。' }],
  } as const satisfies AgentExecutionConfiguration
  return {
    ...cli, executionConfiguration,
    prepare: (args, values): AcpLaunch => ({ args, sessionModel: profileSchema.parse(values).model, permission: () => 'ask' }),
    prepareModelTest: (args, model): AcpLaunch => ({ args, sessionModel: model }),
    sessionMetadata: { fallback: {}, read: sessionModelMetadata },
    ...(login ? { authenticationTerminal: { credentialCompatibility: 'unknown' as const, createLaunch: () => ({ ...login, ...(cli.configHome ? { configHome: cli.configHome } : {}) }) } } : {}),
  } satisfies AcpCliProvider
}
