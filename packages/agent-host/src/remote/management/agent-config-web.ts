import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defaultLocalProviderCatalog } from '../../providers/registry.ts'
import { MAX_AGENT_CONFIG_BYTES, NodeAgentConfigError, nodeAgentConfigResponse } from './agent-config-protocol.ts'
import { NodeAgentConfigStore } from './agent-config-store.ts'
import { NodeAgentConfigService } from './agent-config.ts'
import { readAgentHostConfig } from './config.ts'
import { syncAgentHostManagedHomes } from './provider-model-config.ts'

export async function routeLocalAgentConfig(req: IncomingMessage, res: ServerResponse, path: string, configPath: string,
  json: (status: number, value: unknown) => void): Promise<boolean> {
  const matched = /^\/api\/providers\/([a-z0-9][a-z0-9-]{0,31})\/config$/.exec(path)
  if (!matched || (req.method !== 'GET' && req.method !== 'PUT')) return false
  const result = await nodeAgentConfigResponse(async () => {
    const providerId = matched[1]!
    const definition = defaultLocalProviderCatalog.get(providerId)
    if (!definition?.configuration?.remoteDefaults?.length) throw new NodeAgentConfigError('unsupportedProvider')
    const config = readAgentHostConfig(configPath)
    syncAgentHostManagedHomes(config.stateDir)
    let body: Record<string, unknown> | undefined
    if (req.method === 'PUT') {
      if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new NodeAgentConfigError('invalidRequest')
      body = await readConfigBody(req)
    }
    const status = await definition.discovery?.probe({ stateDir: config.stateDir }).catch(() => undefined)
    const db = new DatabaseSync(join(config.stateDir, 'agent-host.sqlite'))
    try {
      const service = new NodeAgentConfigService(new NodeAgentConfigStore(db), defaultLocalProviderCatalog, config.providerPolicies)
      return body ? service.apply('local-web', { ...body, providerId }, status) : service.get({ providerId }, status)
    } finally {
      db.close()
    }
  })
  const statuses = { forbidden: 403, unsupportedProvider: 404, unavailable: 503 } as const
  res.setHeader('cache-control', 'no-store')
  json(result.ok ? 200 : statuses[result.error.code as keyof typeof statuses] ?? 400, result)
  return true
}

async function readConfigBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0
  const chunks: Buffer[] = []
  try {
    // Leave the connection usable long enough to return the structured size error.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const bytes = Buffer.from(chunk)
      size += bytes.length
      if (size > MAX_AGENT_CONFIG_BYTES) { req.resume(); throw new NodeAgentConfigError('invalidRequest') }
      chunks.push(bytes)
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new NodeAgentConfigError('invalidRequest')
    return body
  } catch { throw new NodeAgentConfigError('invalidRequest') }
}
