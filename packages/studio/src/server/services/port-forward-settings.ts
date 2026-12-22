import { randomUUID } from 'node:crypto'
import { renameSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import type { PortForwardSettings, PortForwardSettingsResponse } from '../../shared/port-forward.js'
import {
  IS_WIN_HOST,
  WSL_INFO,
  rtReadText,
  rtRemoveFileSync,
  rtWriteText,
  toHostPath,
} from '../infra/runtime.js'
import { listHubConnectionAddresses } from './execution-hub/connection-addresses.js'
import { type PortForwarder, portForwardDefaults, readPortForwardConfig } from './port-forwarder.js'

const prefix = 'SUPERAGENT_MANAGER_PORT_FORWARD'
const fields = {
  listenHost: '_HOST',
  targetHost: '_TARGET_HOST',
  startPort: '_START',
  endPort: '_END',
} as const
export const forwardSettingsDefaults: PortForwardSettings = {
  enabled: false,
  listenHost: '',
  targetHost: '127.0.0.1',
  startPort: portForwardDefaults.startPort,
  endPort: portForwardDefaults.endPort,
}

function validate(input: unknown): PortForwardSettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('端口转发配置格式无效')
  const value = input as PortForwardSettings
  if (
    typeof value.enabled !== 'boolean' ||
    typeof value.listenHost !== 'string' ||
    typeof value.targetHost !== 'string' ||
    typeof value.startPort !== 'number' ||
    typeof value.endPort !== 'number'
  )
    throw new Error('端口转发配置字段无效')
  const settings = {
    enabled: value.enabled,
    listenHost: value.listenHost.trim(),
    targetHost: value.targetHost.trim(),
    startPort: value.startPort,
    endPort: value.endPort,
  }
  if (!settings.targetHost) throw new Error('请填写转发目标 IP 地址')
  // 关闭状态允许尚未选择网卡，但仍校验其它字段，防止无效草稿影响下次启用。
  readPortForwardConfig({
    env: { [prefix]: '1' },
    ...settings,
    listenHost: settings.listenHost || (settings.enabled ? '' : '192.0.2.1'),
  })
  return settings
}

export function readForwardSettings(configDir: string): {
  saved: PortForwardSettings | null
  warning?: string
} {
  if (IS_WIN_HOST && !WSL_INFO.available) return { saved: null, warning: '请先连接 WSL，再保存端口转发配置' }
  try {
    return { saved: validate(JSON.parse(rtReadText(`${configDir}/port-forward.json`))) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { saved: null }
    return { saved: null, warning: '无法读取 config/port-forward.json，已忽略该文件。请检查或重新保存配置。' }
  }
}

export function saveForwardSettings(configDir: string, input: unknown) {
  if (IS_WIN_HOST && !WSL_INFO.available) throw new Error('请先连接 WSL，再保存端口转发配置')
  const saved = validate(input)
  const target = `${configDir}/port-forward.json`
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    rtWriteText(temporary, `${JSON.stringify(saved, null, 2)}\n`, 0o600)
    renameSync(toHostPath(temporary), toHostPath(target))
  } finally {
    rtRemoveFileSync(temporary)
  }
  return { saved }
}

export function resolveForwardSettings(
  saved: PortForwardSettings | null,
  env: NodeJS.ProcessEnv = process.env,
) {
  const settings = saved ?? forwardSettingsDefaults
  const merged: NodeJS.ProcessEnv = { [prefix]: settings.enabled ? '1' : '0' }
  for (const [field, suffix] of Object.entries(fields))
    merged[prefix + suffix] = String(settings[field as keyof typeof fields])
  const overrides = [prefix, ...Object.values(fields).map((suffix) => prefix + suffix)].filter(
    (key) => env[key] !== undefined && env[key]?.trim() !== '',
  )
  for (const key of overrides) merged[key] = env[key]
  return { config: readPortForwardConfig({ env: merged }), overrides }
}

export function describeForwardSettings(
  settings: ReturnType<typeof readForwardSettings>,
  forwarder: PortForwarder | null,
  startupError?: string,
  env: NodeJS.ProcessEnv = process.env,
): PortForwardSettingsResponse {
  let desired: ReturnType<typeof resolveForwardSettings>
  let warning = settings.warning
  try {
    desired = resolveForwardSettings(settings.saved, env)
  } catch (error) {
    desired = {
      config: null,
      overrides: Object.keys(env).filter(
        (key) => key === prefix || Object.values(fields).some((suffix) => key === prefix + suffix),
      ),
    }
    warning = [warning, error instanceof Error ? error.message : String(error)].filter(Boolean).join('；')
  }
  const active = forwarder?.config ?? null
  const next = desired.config
  const pendingRestart =
    Boolean(active) !== Boolean(next) ||
    Boolean(
      active &&
        next &&
        (active.listenHost !== next.listenHost ||
          active.targetHost !== next.targetHost ||
          active.startPort !== next.startPort ||
          active.endPort !== next.endPort),
    )
  return {
    ...settings,
    warning,
    defaults: { ...forwardSettingsDefaults },
    active,
    activePorts: [...(forwarder?.activePorts ?? [])],
    failures: (forwarder?.failures ?? []).map(({ port, error }) => ({ port, message: error.message })),
    startupError,
    overrides: desired.overrides,
    pendingRestart,
    interfaces: listHubConnectionAddresses('::', 1, 'ws', networkInterfaces()).map(
      ({ interfaceName, address }) => ({ name: interfaceName, address }),
    ),
  }
}
