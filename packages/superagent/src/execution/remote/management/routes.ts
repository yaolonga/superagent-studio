import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RemoteAgentHostConfig } from '../cli.ts'
import { hubRoute, parseHubRoute, type EndpointOwner } from '../endpoint-ownership.ts'
import { activeAgentHostConfig, readAgentHostConfig } from './config.ts'
import { agentHostStatus } from './process-control.ts'
import { lockAgentHostState } from './state-lock.ts'

interface Route extends EndpointOwner { endpoint: string }
interface Migration { from: string; to: string; client?: string }

function storedRoutes(db: DatabaseSync): Route[] {
  return db.prepare(`SELECT controller_id AS controllerId, profile_id AS profileId, endpoint
    FROM remote_endpoint_owner ORDER BY controller_id, profile_id`).all() as unknown as Route[]
}

function describe(route: Route) {
  const { controllerId, profileId, endpoint } = route
  const routeId = createHash('sha256').update(JSON.stringify([controllerId, profileId, endpoint])).digest('hex').slice(0, 24)
  const hub = parseHubRoute(endpoint, route)
  // Existing direct pins keep the raw bind host. Bracket IPv6 only for display to retain their identity.
  const address = new URL(hub?.hub ?? endpoint.replace(/^direct:\/\/([0-9a-f]*:[0-9a-f:]+):(\d+)$/i, 'direct://[$1]:$2'))
  return { routeId, controllerId, profileId, kind: hub ? 'hub' : address.protocol === 'direct:' ? 'listen' : 'server',
    address: `${address.protocol}//${address.host}`, clientId: hub?.clientId }
}

function target(config: RemoteAgentHostConfig, owner: EndpointOwner, { to, client }: Migration): string {
  if (to === 'hub') {
    if (!config.hub?.token?.trim()) throw new Error('请先在该节点配置 Hub 地址和 Token')
    if (!client || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(client)) {
      throw new Error('--client 必须是 Manager 中 SuperAgent 的客户端 ID（UUID）')
    }
    const url = new URL('/ws/execution-hub/node', config.hub.endpointUrl)
    if (!['ws:', 'wss:'].includes(url.protocol)) throw new Error('无效的 Hub WebSocket 地址')
    return hubRoute(url.toString(), client, owner)
  }
  if (client !== undefined) throw new Error('--client 仅用于 --to hub')
  if (to === 'listen' && config.listen) return `direct://${config.listen.host}:${config.listen.port}`
  const server = /^server:([1-9]\d*)$/.exec(to)
  const url = server && config.servers[Number(server[1]) - 1]?.url
  if (url && ['ws:', 'wss:'].includes(new URL(url).protocol)) return url
  throw new Error('--to 必须指向当前配置中的 hub、listen 或 server:序号（从 1 开始）')
}

function assertQuiescent(db: DatabaseSync, { controllerId, profileId }: EndpointOwner) {
  // A start is durable before its attempt exists. Check both tables, treating missing identity as unconfirmed.
  const busy = db.prepare(`SELECT 1 FROM execution_attempt
    WHERE COALESCE(NULLIF(controller_id, ''), ?) = ? AND COALESCE(NULLIF(profile_id, ''), ?) = ?
      AND (COALESCE(observation_json ->> '$.state', '') NOT IN ('terminal', 'idle')
        OR observation_json ->> '$.ownedWork' IS NOT 'confirmed-stopped') LIMIT 1`)
    .get(controllerId, controllerId, profileId, profileId)
  const pending = db.prepare(`SELECT 1 FROM execution_command WHERE status NOT IN ('settled', 'rejected', 'failed')
    AND COALESCE(NULLIF(receipt_json ->> '$.ref.scope.controllerId', ''), ?) = ?
    AND COALESCE(NULLIF(receipt_json ->> '$.ref.scope.profileId', ''), ?) = ? LIMIT 1`)
    .get(controllerId, controllerId, profileId, profileId)
  if (busy || pending) throw new Error('存在未确认停止的任务或未结算命令，请先在原连接核对并结束任务')
}

function rebind(db: DatabaseSync, config: RemoteAgentHostConfig, migration: Migration) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const route = storedRoutes(db).find(row => describe(row).routeId === migration.from)
    if (!route) throw new Error('原绑定不存在或已变更，请重新执行 routes 核对 routeId')
    const endpoint = target(activeAgentHostConfig(config), route, migration)
    if (endpoint === route.endpoint) throw new Error('已经绑定该目标')
    assertQuiescent(db, route)
    const result = db.prepare(`UPDATE OR IGNORE remote_endpoint_owner SET endpoint = ?
      WHERE endpoint = ? AND controller_id = ? AND profile_id = ?`)
      .run(endpoint, route.endpoint, route.controllerId, route.profileId)
    if (result.changes !== 1) throw new Error('目标已被其他归属使用，拒绝接管')
    const next = describe({ ...route, endpoint })
    db.exec('COMMIT')
    return next
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Local CLI only. The running host never exposes a route mutation RPC. */
export async function manageAgentHostRoutes(configPath: string, migration?: Migration) {
  if (!existsSync(configPath)) throw new Error('配置文件不存在，请核对 --config')
  if (migration && (await agentHostStatus(configPath)).pid) throw new Error('请先停止 AgentHost 再迁移绑定')
  const config = readAgentHostConfig(configPath)
  const file = join(config.stateDir, 'agent-host.sqlite')
  if (!existsSync(file)) throw new Error('该状态目录没有 AgentHost 账本，请核对 --config 和 stateDir')
  const release = migration && lockAgentHostState(config.stateDir)
  try {
    const db = new DatabaseSync(file, { readOnly: !migration })
    try { return migration ? rebind(db, config, migration) : storedRoutes(db).map(describe) }
    finally { db.close() }
  } finally { release?.() }
}
