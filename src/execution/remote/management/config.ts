import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname, homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { RemoteAgentHostConfig } from '../cli.ts'

export function defaultAgentHostConfigPath(): string { return join(homedir(), '.dsh-agent-host', 'agent-host.config.json') }
export function resolveConfigPath(path?: string): string { return resolve(path || defaultAgentHostConfigPath()) }

export function expandAgentHostPath(value: string): string {
  const expanded = value === '~' ? homedir() : value.startsWith('~/') || value.startsWith('~\\')
    ? join(homedir(), value.slice(2)) : value
  return resolve(expanded)
}

export function readAgentHostConfig(path?: string): RemoteAgentHostConfig {
  const configPath = resolveConfigPath(path)
  if (!existsSync(configPath)) return { nodeId: stableAgentHostNodeId(dirname(configPath)), stateDir: dirname(configPath), servers: [] }
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<RemoteAgentHostConfig>
  const stateDir = expandAgentHostPath(config.stateDir?.trim() || dirname(configPath))
  return { ...config, nodeId: config.nodeId?.trim() || stableAgentHostNodeId(stateDir), stateDir, servers: config.servers ?? [] }
}

export function writeAgentHostConfig(input: unknown, path?: string): RemoteAgentHostConfig {
  const value = input as Partial<RemoteAgentHostConfig>
  if (!value || typeof value !== 'object') throw new Error('配置必须是 JSON 对象')
  const configPath = resolveConfigPath(path)
  const stateDir = expandAgentHostPath(value.stateDir?.trim() || dirname(configPath))
  const nodeId = value.nodeId?.trim() || stableAgentHostNodeId(stateDir)
  if (!Array.isArray(value.servers)) throw new Error('servers 必须是数组')
  for (const server of value.servers) {
    if (!server || !server.url?.trim()) throw new Error('每个 server 都必须填写 WebSocket 地址')
    let endpoint: URL
    try { endpoint = new URL(server.url) } catch { throw new Error('server 地址必须是有效的 ws:// 或 wss:// URL') }
    if (endpoint.protocol !== 'ws:' && endpoint.protocol !== 'wss:') throw new Error('server 地址必须使用 ws:// 或 wss://')
  }
  if (value.hub) {
    if (!value.hub.endpointUrl?.trim() || !value.hub.token?.trim()) throw new Error('Hub 地址和 Token 必须同时填写')
    let endpoint: URL
    try { endpoint = new URL(value.hub.endpointUrl) } catch { throw new Error('Hub 地址必须是有效的 ws:// 或 wss:// URL') }
    if (endpoint.protocol !== 'ws:' && endpoint.protocol !== 'wss:') throw new Error('Hub 地址必须使用 ws:// 或 wss://')
  }
  if (value.listen && (!value.listen.host?.trim() || !Number.isInteger(value.listen.port)
    || value.listen.port < 1 || value.listen.port > 65535 || !value.listen.token?.trim())) {
    throw new Error('直连监听模式需要有效 Host、Port 和 Token')
  }
  const config: RemoteAgentHostConfig = {
    ...value,
    nodeId,
    stateDir,
    servers: value.servers,
  }
  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  return config
}

export function stableAgentHostNodeId(stateDir: string): string {
  mkdirSync(stateDir, { recursive: true })
  const file = join(stateDir, 'node-id')
  try { const existing = readFileSync(file, 'utf8').trim(); if (existing) return existing } catch { /* Create below. */ }
  const created = `${hostname()}-${randomUUID().slice(0, 8)}`
  try { writeFileSync(file, `${created}\n`, { flag: 'wx', mode: 0o600 }); return created }
  catch { return readFileSync(file, 'utf8').trim() || created }
}
