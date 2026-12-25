import { createHmac, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { hostname, homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { RemoteAgentHostConfig } from '../cli.ts'
import { remoteClientUrlKey } from '@superagent-studio/contracts/connection-config'
import { managementAccess } from '@superagent-studio/contracts/management-preview'
import { nodeAgentPolicies } from './agent-config-protocol.ts'
import { resolveNodeGitPolicy } from '@superagent-studio/contracts/git-policy'

export function defaultAgentHostConfigPath(homeDir = homedir()): string {
  return join(homeDir, '.superagent-studio', 'agent-host', 'agent-host.config.json')
}

export function resolveConfigPath(path?: string): string { return resolve(path || defaultAgentHostConfigPath()) }

export interface AgentHostUiAddress { host: string; port: number }
export interface AgentHostFileConfig extends RemoteAgentHostConfig {
  readonly ui?: Partial<AgentHostUiAddress>
}
export const defaultAgentHostUi: AgentHostUiAddress = { host: '127.0.0.1', port: 19831 }
export const defaultMaxConcurrentAttempts = 4

export function agentHostUiUrl({ host, port }: AgentHostUiAddress): string {
  return `http://${host === '::1' ? '[::1]' : host}:${port}`
}

export function isLoopbackUiHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'))
}

/** Trust the configured WebSocket destination, never headers supplied by the browser. */
export function secureManagementEndpoint(endpoint: string): boolean {
  const { protocol, hostname } = new URL(endpoint)
  return protocol === 'wss:' || (protocol === 'ws:' && isLoopbackUiHost(hostname.replace(/^\[|\]$/g, '')))
}

/** Scope write receipts to a credential and route without persisting URLs, tokens or Hub client IDs. */
export function managementActor(route: string, token?: string, scope: 'project' | 'hub' = 'project'): string {
  const digest = createHmac('sha256', token ?? '').update(JSON.stringify([scope, route])).digest('hex')
  return 'management:' + digest
}

export function validateAgentHostUi({ host, port }: AgentHostUiAddress, allowDynamicPort = false): void {
  const validHost = typeof host === 'string' && (host === 'localhost' || isIP(host) !== 0)
  if (!validHost) {
    throw new Error('AgentHost 管理页地址（ui.host 或 --ui-host）必须为 localhost 或有效的 IP 地址')
  }
  if (!Number.isInteger(port) || port < (allowDynamicPort ? 0 : 1) || port > 65535) {
    throw new Error('AgentHost 管理页端口（ui.port 或 --ui-port）必须为 1 到 65535 的整数')
  }
}

function resolveAgentHostUi(setting: unknown, overrides: Partial<AgentHostUiAddress> = {},
  fallback = defaultAgentHostUi): AgentHostUiAddress {
  if (setting !== undefined && (!setting || typeof setting !== 'object' || Array.isArray(setting))) {
    throw new Error('AgentHost 管理页配置 ui 必须是 JSON 对象')
  }
  const { host = defaultAgentHostUi.host, port = defaultAgentHostUi.port } =
    (setting as Partial<AgentHostUiAddress> | undefined) ?? fallback
  const ui = { host, port, ...overrides }
  validateAgentHostUi(ui)
  return ui
}

export function readAgentHostUi(configPath: string, overrides: Partial<AgentHostUiAddress> = {},
  fallback?: AgentHostUiAddress): AgentHostUiAddress {
  return resolveAgentHostUi(readConfigFile(resolveConfigPath(configPath)).ui, overrides, fallback)
}

export function expandAgentHostPath(value: string): string {
  const expanded = value === '~' ? homedir() : value.startsWith('~/') || value.startsWith('~\\')
    ? join(homedir(), value.slice(2)) : value
  return resolve(expanded)
}

function configuredNodeId(value: string | undefined, stateDir: string): string {
  // Omission or an empty form field requests a generated ID. Never silently rewrite an explicit ID.
  return value === undefined || value === '' ? stableAgentHostNodeId(stateDir) : value
}

function readConfigFile(configPath: string): Partial<AgentHostFileConfig> {
  if (!existsSync(configPath)) return {}
  const text = readFileSync(configPath, 'utf8')
  let config: Partial<AgentHostFileConfig>
  try { config = JSON.parse(text) } catch { throw new Error('配置文件不是有效的 JSON，请检查文件格式。') }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('配置文件必须包含一个 JSON 对象。')
  return config
}

/** Reading CLI inventory must not create a node identity, directories or a live service. */
function readSettings(path?: string) {
  const configPath = resolveConfigPath(path)
  const config = readConfigFile(configPath)
  const stateDir = expandAgentHostPath(config.stateDir?.trim() || dirname(configPath))
  return { config, stateDir }
}

export function readAgentHostStateDir(path?: string): string { return readSettings(path).stateDir }
export function readAgentHostGitPolicy(path?: string) { return resolveNodeGitPolicy(readSettings(path).config.gitPolicy) }

export function readAgentHostConfig(path?: string): AgentHostFileConfig {
  const { config, stateDir } = readSettings(path)
  return { ...config, nodeId: configuredNodeId(config.nodeId, stateDir), stateDir, servers: config.servers ?? [] }
}

/** Start and rebind use the same subset. The UI reads the unfiltered config to preserve disabled entries. */
export function activeAgentHostConfig(value: RemoteAgentHostConfig, options: { allowDynamicPort?: boolean } = {}): RemoteAgentHostConfig {
  const { maxConcurrentAttempts = defaultMaxConcurrentAttempts } = value
  if (!Number.isSafeInteger(maxConcurrentAttempts) || maxConcurrentAttempts < 1) {
    throw new Error('节点并发上限 maxConcurrentAttempts 必须是正整数')
  }
  if (typeof value.nodeId !== 'string' || !value.nodeId || value.nodeId !== value.nodeId.trim() || value.nodeId === 'self') {
    throw new Error('节点 ID 不能为空、不能带首尾空白，也不能使用保留名 self')
  }
  for (const enabled of [value.serversEnabled, value.listen?.enabled, value.hub?.enabled, value.hub?.agentModelTestEnabled]) {
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('连接开关必须为布尔值')
  }
  if (value.hub?.agentConfigAccess !== undefined && !['read', 'manage'].includes(value.hub.agentConfigAccess)) {
    throw new Error('Hub 智能体配置权限必须为 read 或 manage')
  }
  if (value.providerPolicies !== undefined && !nodeAgentPolicies.safeParse(value.providerPolicies).success) {
    throw new Error('智能体权限上限必须按 providerPolicies 中的智能体和字段填写允许值列表')
  }
  if (value.gitPolicy !== undefined) resolveNodeGitPolicy(value.gitPolicy)
  if (!Array.isArray(value.servers)) throw new Error('servers 必须是数组')
  const accessLevels = [value.listen?.managementAccess, value.hub?.managementAccess, value.hub?.projectManagementAccess,
    ...value.servers.map(server => server?.managementAccess)]
  if (accessLevels.some(level => level !== undefined && !managementAccess.safeParse(level).success)) {
    throw new Error('远程管理权限必须为 none、read、agents 或 full')
  }
  const configuredServers = value.serversEnabled === false ? [] : value.servers
  const listen = value.listen?.enabled === false ? undefined : value.listen
  const hub = value.hub?.enabled === false ? undefined : value.hub
  if (value.serversEnabled && !configuredServers.length) throw new Error('启用客户端后请至少添加一个 SuperAgent 地址')
  const addresses = new Set<string>()
  const servers: RemoteAgentHostConfig['servers'][number][] = []
  for (const server of configuredServers) {
    if (server?.enabled !== undefined && typeof server.enabled !== 'boolean') {
      throw new Error('连接开关必须为布尔值')
    }
    if (server?.name !== undefined && (typeof server.name !== 'string' || server.name.trim().length > 80)) {
      throw new Error('SuperAgent 名称必须为 80 字以内的文本')
    }
    if (typeof server?.url !== 'string' || !server.url.trim()) throw new Error('每个 server 都必须填写 WebSocket 地址')
    const endpoint = remoteClientUrlKey(server.url)
    if (!endpoint) throw new Error('server 地址必须使用 ws:// 或 wss://，不能包含用户名、密码、空白或片段')
    if (addresses.has(endpoint)) throw new Error('不能重复连接同一 SuperAgent 地址')
    addresses.add(endpoint)
    if (server.enabled !== false) servers.push(server)
  }
  if (hub) {
    if (!hub.endpointUrl?.trim() || !hub.token?.trim()) throw new Error('Hub 地址和 Token 必须同时填写')
    if (!remoteClientUrlKey(hub.endpointUrl)) throw new Error('Hub 地址必须是有效的 ws:// 或 wss:// URL')
  }
  if (listen && (!listen.host?.trim() || !Number.isInteger(listen.port)
    || listen.port < (options.allowDynamicPort ? 0 : 1) || listen.port > 65535 || !listen.token?.trim())) {
    throw new Error('服务端需要监听地址、有效端口和 Token')
  }
  return { ...value, servers, listen, hub, maxConcurrentAttempts }
}

export function readAgentHostStartupConfig(path?: string): RemoteAgentHostConfig {
  const configPath = resolveConfigPath(path)
  if (existsSync(configPath)) {
    const { ui: _ui, ...settings } = readAgentHostConfig(configPath)
    const config = activeAgentHostConfig(settings)
    if (config.servers.length || config.hub || config.listen) return config
  }
  throw new Error('请先启用至少一种连接，并在 AgentHost 管理页保存配置。')
}

export function writeAgentHostConfig(input: unknown, path?: string): AgentHostFileConfig {
  const value = input as Partial<AgentHostFileConfig>
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('配置必须是 JSON 对象')
  resolveAgentHostUi(value.ui)
  const configPath = resolveConfigPath(path)
  const stateDir = expandAgentHostPath(value.stateDir?.trim() || dirname(configPath))
  const nodeId = configuredNodeId(value.nodeId, stateDir)
  const servers = Array.isArray(value.servers)
    ? value.servers.map(server => {
        if (!server || typeof server !== 'object') return server
        const name = typeof server.name === 'string' ? server.name.trim() : server.name
        const enabled = server.enabled
        const { name: _name, enabled: _enabled, ...rest } = server
        return {
          ...(name ? { name } : {}),
          ...rest,
          ...(enabled === false ? { enabled: false } : {}),
        }
      })
    : value.servers ?? []
  const config: AgentHostFileConfig = {
    ...value,
    nodeId,
    stateDir,
    servers,
  }
  activeAgentHostConfig(config)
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
