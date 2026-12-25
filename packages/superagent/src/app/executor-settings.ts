/** Project executor settings for readers and restore omitted direct-connection credentials on save. */
import { UserError } from '@superagent-studio/core'
import { remoteClientEndpoints, remoteClientUrlKey } from '@superagent-studio/contracts/connection-config'
import type { Settings, SettingsOrigin } from '../policy.ts'

type Executor = Settings['executor']
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Only operators can configure remote credentials, auxiliary model calls or sandbox recipes. */
export function modelExecutorSettings({ remoteServer: _remoteServer, ciTrial: _trial, semanticWatchdog: _patrol,
  managerAgentDefaults: _defaults, ...executor }: Executor) {
  return executor
}

export function panelExecutorSettings({ remoteServer, managerAgentDefaults, ...executor }: Executor) {
  const directTokenIndices = remoteClientEndpoints(remoteServer).flatMap((client, index) => client.token ? [index] : [])
  const { clientToken: _clientToken, clients, ...server } = remoteServer ?? {}
  const value = {
    ...executor,
    ...(remoteServer ? { remoteServer: {
      ...server,
      ...(clients ? { clients: clients.map(({ token: _token, ...client }) => client) } : {}),
    } } : {}),
  }
  return { value, directTokenIndices, ...(managerAgentDefaults ? { managerAgentDefaults } : {}) }
}

/** Resolve omissions before schema defaults erase the distinction between an omitted token and an explicit clear. */
export function resolveExecutorEdit(input: unknown, current: Executor, origin: SettingsOrigin): unknown {
  if (!record(input)) return input
  const value = { ...input }
  // Preserve review controls when an older client edits a different executor setting.
  if (value.reviewGate === undefined) value.reviewGate = current.reviewGate
  if (value.manualReviewOnly === undefined && current.manualReviewOnly !== undefined) value.manualReviewOnly = current.manualReviewOnly
  if (origin !== 'panel' && (Boolean(value.manualReviewOnly) !== Boolean(current.manualReviewOnly)
    || (current.manualReviewOnly && value.reviewGate !== true))) throw new UserError('panelOnlyReview')
  // The built-in route is an initialization default. Only an explicit routing edit changes dispatch.
  if (value.routing === undefined) value.routing = current.routing
  if (value.managerAgentDefaults !== undefined && origin !== 'panel') throw new UserError('panelOnlyEnvironment')
  if (value.managerAgentDefaults === undefined && current.managerAgentDefaults) value.managerAgentDefaults = current.managerAgentDefaults
  for (const field of ['semanticWatchdog', 'ciTrial'] as const) {
    if (value[field] !== undefined && origin !== 'panel') throw new UserError('panelOnlyEnvironment')
    if (value[field] === undefined && current[field] !== undefined) value[field] = current[field]
    if (value[field] === null) delete value[field]
  }
  const previous = current.remoteServer
  if (value.remoteServer === undefined) return previous ? { ...value, remoteServer: previous } : value
  if (origin !== 'panel') throw new UserError('panelOnlyEnvironment')
  if (!record(value.remoteServer)) return value

  const submitted = value.remoteServer
  const next: Record<string, unknown> = { ...previous, ...submitted }
  const saved = new Map<string, string>()
  for (const client of remoteClientEndpoints(previous)) {
    const key = remoteClientUrlKey(client.url)
    if (key && client.token) saved.set(key, client.token)
  }
  const tokenFor = (url: unknown) => typeof url === 'string' ? saved.get(remoteClientUrlKey(url) ?? '') : undefined
  if (Array.isArray(submitted.clients)) {
    // An explicit list replaces the old single endpoint, including when deleting the last row.
    delete next.endpointUrl
    delete next.clientToken
    next.clients = submitted.clients.map(client => {
      if (!record(client) || client.token !== undefined) return client
      const token = tokenFor(client.url)
      return token ? { ...client, token } : client
    })
  } else if (submitted.clientToken === undefined && next.clients === undefined) {
    next.clientToken = tokenFor(next.endpointUrl) ?? ''
  }
  return { ...value, remoteServer: next }
}
