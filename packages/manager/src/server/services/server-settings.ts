import { randomUUID } from 'node:crypto'
import { renameSync } from 'node:fs'
import { isIP } from 'node:net'
import type { ManagerServerSettings, ManagerServerSettingsResponse } from '../../shared/types.js'
import { IS_WIN_HOST, WSL_INFO, rtReadText, rtRemoveFileSync, rtWriteText, toHostPath } from '../infra/runtime.js'

interface SavedSettings {
  saved: ManagerServerSettings | null
  warning?: string
}

const defaults: ManagerServerSettings = { host: '127.0.0.1', port: 3090 }
const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

function parseHost(value: unknown): string {
  const host = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (isIP(host) === 4) return host
  if (isIP(host) === 6 && !host.includes('%')) return new URL(`http://[${host}]`).hostname.slice(1, -1)
  if (host.length <= 253 && !/^[\d.]+$/.test(host) && host.split('.').every(label => hostLabel.test(label))) {
    return host
  }
  throw new Error('监听地址须为 IP 或主机名，请去掉协议、端口和路径')
}

function validateSettings(input: unknown): ManagerServerSettings {
  const { host, port } = (input ?? {}) as Partial<ManagerServerSettings>
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('监听端口须为 1024 到 65535 之间的整数')
  }
  return { host: parseHost(host), port }
}

export function readServerSettings(configDir: string): SavedSettings {
  if (IS_WIN_HOST && !WSL_INFO.available) return { saved: null, warning: '请先连接 WSL，再保存服务器配置' }
  try {
    const raw = JSON.parse(rtReadText(`${configDir}/server.json`))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('配置格式无效')
    return { saved: validateSettings({ ...defaults, ...raw }) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { saved: null }
    return { saved: null, warning: '无法读取 config/server.json，已忽略该文件。请检查文件或重新保存配置。' }
  }
}

export function saveServerSettings(configDir: string, input: unknown): SavedSettings {
  if (IS_WIN_HOST && !WSL_INFO.available) throw new Error('请先连接 WSL，再保存服务器配置')
  const saved = validateSettings(input)
  const target = `${configDir}/server.json`
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    rtWriteText(temporary, `${JSON.stringify(saved, null, 2)}\n`, 0o600)
    renameSync(toHostPath(temporary), toHostPath(target))
  } finally {
    rtRemoveFileSync(temporary)
  }
  return { saved }
}

/** 启动器只在选好运行根和 WSL 发行版后调用。地址和端口分别取优先级最高的一项。 */
export function resolveServerSettings(
  options: { host?: string; port?: string },
  env: { HOST?: string; PORT?: string },
  saved: ManagerServerSettings | null,
) {
  const overrides = [
    options.host ? '--host' : '',
    options.port ? '--port' : '',
    env.HOST?.trim() ? 'HOST' : '',
    env.PORT?.trim() ? 'PORT' : '',
  ].filter(Boolean)
  const host = options.host ?? (env.HOST?.trim() || saved?.host || defaults.host)
  const port = options.port ?? (env.PORT?.trim() || String(saved?.port ?? defaults.port))
  return { ...validateSettings({ host, port: /^\d+$/.test(port) ? Number(port) : NaN }), overrides }
}

export function describeServerSettings(
  active: ManagerServerSettings,
  settings: SavedSettings,
  startCommand: string,
  overrides = '',
): ManagerServerSettingsResponse {
  const { saved } = settings
  return {
    active,
    ...settings,
    pendingRestart: !!saved && (active.host !== saved.host || active.port !== saved.port),
    overrides: overrides.split(',').filter(flag => ['--host', '--port', 'HOST', 'PORT'].includes(flag)),
    startCommand,
  }
}
