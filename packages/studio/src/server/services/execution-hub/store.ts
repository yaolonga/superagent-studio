import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { ExecutionHubClient, ExecutionHubClientInput } from '../../../shared/types.js'
import { PATHS } from '../../infra/exec.js'
import { rtReadText, rtWriteText } from '../../infra/runtime.js'

export type HubClientType = ExecutionHubClient['type']
type HubClient = Omit<ExecutionHubClient, 'connected' | 'nodeIds'>
interface HubStoreFile { version: 1; clients: HubClient[] }
const path = process.env.SUPERAGENT_MANAGER_HUB_STATE_FILE || `${PATHS.state}/execution-hub.json`
const digest = (token: string) => createHash('sha256').update(token).digest()
const tokenPattern = /^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/
const validDate = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))

export class HubStoreError extends Error {}

function validClient(input: unknown): input is HubClient {
  if (!input || typeof input !== 'object') return false
  const client = input as Partial<HubClient>
  return typeof client.id === 'string' && Boolean(client.id.trim()) &&
    typeof client.name === 'string' && Boolean(client.name.trim()) && client.name.length <= 100 &&
    (client.type === 'executor' || client.type === 'superagent') &&
    typeof client.token === 'string' && client.token.length >= 16 && client.token.length <= 512 && tokenPattern.test(client.token) &&
    validDate(client.createdAt) && (client.revokedAt === undefined || validDate(client.revokedAt))
}

function read(): HubStoreFile {
  let text: string
  try {
    text = rtReadText(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, clients: [] }
    throw new HubStoreError('无法读取执行器 Hub 状态文件，请检查文件和访问权限')
  }
  let parsed: Partial<HubStoreFile> | null
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HubStoreError('执行器 Hub 状态文件的 JSON 已损坏，请检查或从备份恢复')
  }
  if (parsed?.version !== 1) throw new HubStoreError('不支持此执行器 Hub 状态文件版本，当前仅支持版本 1')
  const clients = parsed.clients
  if (!Array.isArray(clients) || !clients.every(validClient) ||
      new Set(clients.map(client => client.id)).size !== clients.length ||
      new Set(clients.map(client => client.token)).size !== clients.length) {
    throw new HubStoreError('执行器 Hub 状态文件中的客户端记录无效或重复，请检查或从备份恢复')
  }
  return { version: 1, clients }
}
function save(data: HubStoreFile): void { rtWriteText(path, `${JSON.stringify(data, null, 2)}\n`, 0o600) }

export function createHubClient(input: ExecutionHubClientInput) {
  const name = input.name.trim()
  if (!name || name.length > 100) throw new Error('客户端名称不能为空且不能超过 100 个字符')
  if (input.type !== 'executor' && input.type !== 'superagent') throw new Error('无效的客户端类型')
  const token = input.token?.trim() || randomBytes(32).toString('base64url')
  if (token.length < 16 || token.length > 512) throw new Error('Token 长度必须为 16 到 512 个字符')
  if (!tokenPattern.test(token)) throw new Error('Token 含有 WebSocket 不支持的字符，请使用随机生成的 Token')
  const data = read()
  if (data.clients.some(item => item.token === token)) throw new Error('此 Token 已使用，请为新客户端生成独立的 Token')
  const client: HubClient = { id: randomUUID(), name, type: input.type, token, createdAt: new Date().toISOString() }
  data.clients.push(client)
  save(data)
  return client
}

export function authenticateHubToken(token: string | undefined, type: HubClientType): HubClient | undefined {
  if (!token) return undefined
  const expected = digest(token)
  return read().clients.find(item => !item.revokedAt && item.type === type && timingSafeEqual(digest(item.token), expected))
}

export function listHubClients() { return read().clients }
export function revokeHubClient(id: string): HubClient | undefined {
  const data = read()
  const client = data.clients.find(item => item.id === id && !item.revokedAt)
  if (!client) return undefined
  client.revokedAt = new Date().toISOString()
  save(data)
  return client
}
