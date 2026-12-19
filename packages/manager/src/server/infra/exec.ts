import { randomBytes } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { posix } from 'node:path'
import { layout, resolveRuntimeRoot } from './config.js'
import {
  IS_WIN_HOST,
  RUNTIME_HOME,
  type RtExecResult,
  USES_WSL,
  rtExec,
  rtExecSync,
  rtExecWithInput,
  rtReadJson,
  rtSpawn,
  rtWriteText,
} from './runtime.js'

export const RUNTIME = process.env.DSH_SA_BASE || resolveRuntimeRoot(RUNTIME_HOME)
export const PATHS = layout(RUNTIME)
export const DSH_HOME = PATHS.dshHome
export const PROFILES = posix.join(DSH_HOME, 'profiles')
export const PROJECTS = PATHS.projects
export const LOGS = posix.join(PATHS.root, 'bundles', 'dsh-superagent', '.artifacts')
export const MODELS = PATHS.modelsFile
export const HOST = process.env.HOST || '127.0.0.1'
export const PORT = Number(process.env.PORT || 3090)

export function listBindHostCandidates(): string[] {
  const ifaces = networkInterfaces()
  const preferred: string[] = []
  const fallback: string[] = []
  for (const [name, list] of Object.entries(ifaces)) {
    const isVirtual = /^(docker|br-|veth|virbr|lo|tailscale|utun|wg)/i.test(name)
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal) continue
      if (!isVirtual && !item.address.startsWith('172.17.')) preferred.push(item.address)
      else fallback.push(item.address)
    }
  }
  return ['127.0.0.1', ...new Set([...preferred, ...fallback])]
}

/**
 * Resolves a concrete IPv4 address for DSH profile webservers.
 * `@deepseek-ai/dsh-host-webserver` rejects wildcard addresses (`0.0.0.0` / `::`),
 * so when the manager binds a wildcard we pick a concrete non-loopback LAN IPv4
 * (skipping Docker/bridge virtual interfaces when possible).
 */
export function resolveProfileBindHost(): string {
  if (HOST !== '0.0.0.0' && HOST !== '::') return HOST
  const candidates = listBindHostCandidates()
  return candidates[1] ?? '127.0.0.1'
}
export const TOKEN = process.env.PM_TOKEN || randomBytes(18).toString('base64url')

export const RUNTIME_BASE_ENV: Record<string, string> = {
  DSH_HOME,
  NO_PROXY: '127.0.0.1,localhost,::1',
  no_proxy: '127.0.0.1,localhost,::1',
  PATH: `${PATHS.bin}:${posix.join(PATHS.node, 'bin')}:${posix.join(PATHS.dsh, 'bin')}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
}

export type RunResult = RtExecResult

export function run(
  cmd: string,
  args: string[],
  timeout = 180_000,
  extraEnv: Record<string, string | undefined> = {},
  cwd?: string,
  maxBuffer = 4 * 1024 * 1024,
): Promise<RunResult> {
  return rtExec(cmd, args, {
    env: { ...RUNTIME_BASE_ENV, ...extraEnv },
    cwd,
    timeout,
    maxBuffer,
  })
}

export function runWithInput(
  cmd: string,
  args: string[],
  input: string,
  timeout = 60_000,
  extraEnv: Record<string, string | undefined> = {},
): Promise<RunResult> {
  return rtExecWithInput(cmd, args, input, {
    env: { ...RUNTIME_BASE_ENV, ...extraEnv },
    timeout,
  })
}

export function runStreaming(
  command: string,
  args: string[],
  timeoutMs: number,
  extraEnv: Record<string, string | undefined>,
  onChunk?: (text: string) => void,
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = rtSpawn(command, args, { env: { ...RUNTIME_BASE_ENV, ...extraEnv } })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGTERM')
      } catch {
        /* gone */
      }
      resolve({
        ok: false,
        code: -1,
        stdout,
        stderr: `${stderr}\n[超时 ${Math.round(timeoutMs / 60000)} 分钟]`,
      })
    }, timeoutMs)
    const filterWsl = (raw: string) =>
      process.platform === 'win32'
        ? raw
            .split(/\r?\n/)
            .filter(line => !/^(?:w\0s\0l\0:|wsl:)/.test(line))
            .join('\n')
        : raw
    child.stdout?.on('data', (chunk) => {
      const text = filterWsl(chunk.toString())
      if (!text) return
      stdout += text
      onChunk?.(text)
    })
    child.stderr?.on('data', (chunk) => {
      const text = filterWsl(chunk.toString())
      if (!text) return
      stderr += text
      onChunk?.(text)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, code: -1, stdout, stderr: String(error?.message ?? error) })
    })
    child.on('exit', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: code === 0, code: code ?? -1, stdout, stderr })
    })
  })
}

let cachedGatewayProxy: string | null | undefined
let cachedConfigProxy: { url: string; noProxy: string } | undefined

const DEFAULT_NO_PROXY = '127.0.0.1,localhost'

function readConfigProxy(): { url: string; noProxy: string } {
  if (cachedConfigProxy !== undefined) return cachedConfigProxy
  const cfg = rtReadJson<any>(PATHS.configFile)
  const url = typeof cfg?.proxy?.url === 'string' ? cfg.proxy.url.trim() : ''
  const noProxy =
    typeof cfg?.proxy?.noProxy === 'string' && cfg.proxy.noProxy.trim()
      ? cfg.proxy.noProxy.trim()
      : DEFAULT_NO_PROXY
  cachedConfigProxy = { url, noProxy }
  return cachedConfigProxy
}

/** Detects WSL host gateway proxy (cached so we don't spawn `ip route` repeatedly). */
export function gatewayProxy(): string | undefined {
  if (!USES_WSL) return undefined
  if (cachedGatewayProxy !== undefined) return cachedGatewayProxy ?? undefined
  try {
    const route = rtExecSync('ip', ['route'], { timeout: 5000 })
    const gw = /default via (\d+\.\d+\.\d+\.\d+)/.exec(route)?.[1]
    cachedGatewayProxy = gw ? `http://${gw}:7897` : null
    return cachedGatewayProxy ?? undefined
  } catch {
    cachedGatewayProxy = null
    return undefined
  }
}

export function getPanelProxyEnabled(): boolean {
  const cfg = rtReadJson<any>(PATHS.configFile)
  if (typeof cfg?.panelProxyEnabled === 'boolean') return cfg.panelProxyEnabled
  return true
}

export function setPanelProxyEnabled(enabled: boolean): boolean {
  const next = Boolean(enabled)
  const cfg = rtReadJson<any>(PATHS.configFile) ?? {
    version: 1,
    port: 3090,
    dshHome: null,
    market: { indexes: ['https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json'] },
    managedProfiles: [],
  }
  cfg.panelProxyEnabled = next
  cfg.updatedAt = new Date().toISOString()
  rtWriteText(PATHS.configFile, `${JSON.stringify(cfg, null, 2)}\n`)
  return next
}

export function getProxyConfig(): {
  url: string
  noProxy: string
  effective: string | null
  source: 'config' | 'env' | 'wsl-gateway' | 'none'
} {
  const saved = readConfigProxy()
  if (saved.url) {
    return { url: saved.url, noProxy: saved.noProxy, effective: saved.url, source: 'config' }
  }
  return { url: '', noProxy: saved.noProxy, effective: null, source: 'none' }
}

export function saveProxyConfig(input: { url?: string | null; noProxy?: string | null }) {
  const url = String(input.url ?? '').trim()
  if (url && !/^(https?|socks5h?):\/\/[^\s]+$/i.test(url)) {
    throw new Error('代理地址格式不合法，应以 http://、https:// 或 socks5:// 开头')
  }
  const noProxy = String(input.noProxy ?? '').trim() || DEFAULT_NO_PROXY
  const cfg = rtReadJson<any>(PATHS.configFile) ?? {
    version: 1,
    port: 3090,
    dshHome: null,
    market: { indexes: ['https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json'] },
    managedProfiles: [],
  }
  cfg.proxy = { url: url || null, noProxy }
  cfg.updatedAt = new Date().toISOString()
  rtWriteText(PATHS.configFile, `${JSON.stringify(cfg, null, 2)}\n`)
  cachedConfigProxy = { url, noProxy }
  return getProxyConfig()
}

export function proxyEnv(): Record<string, string> {
  const info = getProxyConfig()
  if (!info.effective) return {}
  return {
    HTTPS_PROXY: info.effective,
    HTTP_PROXY: info.effective,
    https_proxy: info.effective,
    http_proxy: info.effective,
    ALL_PROXY: info.effective,
    NO_PROXY: info.noProxy,
    no_proxy: info.noProxy,
  }
}

export async function testProxyConnection(overrideUrl?: string | null): Promise<{
  ok: boolean
  status: string
  latencyMs: number
  proxy: string | null
  detail: string
}> {
  const trimmed = String(overrideUrl ?? '').trim()
  if (trimmed && !/^(https?|socks5h?):\/\/[^\s]+$/i.test(trimmed)) {
    throw new Error('代理地址格式不合法，应以 http://、https:// 或 socks5:// 开头')
  }
  const proxy = trimmed || getProxyConfig().effective
  const extraEnv: Record<string, string | undefined> = proxy
    ? {
        HTTPS_PROXY: proxy,
        HTTP_PROXY: proxy,
        https_proxy: proxy,
        http_proxy: proxy,
        ALL_PROXY: proxy,
        all_proxy: proxy,
        NO_PROXY: DEFAULT_NO_PROXY,
        no_proxy: DEFAULT_NO_PROXY,
      }
    : {
        HTTPS_PROXY: '',
        HTTP_PROXY: '',
        https_proxy: '',
        http_proxy: '',
        ALL_PROXY: '',
        all_proxy: '',
      }
  const t0 = Date.now()
  const res = await run(
    'curl',
    ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '8', 'https://github.com'],
    12_000,
    extraEnv,
  )
  const latencyMs = Date.now() - t0
  const status = (res.stdout || '').trim() || '000'
  const ok = res.ok && /^[23]\d\d$/.test(status)
  return {
    ok,
    status,
    latencyMs,
    proxy: proxy ?? null,
    detail: ok
      ? `GitHub 连通正常（HTTP ${status}，耗时 ${latencyMs}ms）`
      : `无法连通 GitHub（HTTP ${status}${res.stderr ? `：${res.stderr.slice(0, 120)}` : ''}）`,
  }
}

/** Listening TCP ports inside the runtime (Linux `ss` with macOS `lsof` fallback). */
export async function listeningPorts(
  env: Record<string, string | undefined> = RUNTIME_BASE_ENV,
): Promise<Set<number>> {
  const ss = await run('ss', ['-ltn'], 10_000, env)
  if (ss.ok) {
    return new Set([...ss.stdout.matchAll(/:(\d{2,5})\s/g)].map((m) => Number(m[1])))
  }
  const lsof = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], 10_000, env)
  return new Set([...lsof.stdout.matchAll(/:(\d{2,5})\s+\(LISTEN\)/g)].map((m) => Number(m[1])))
}

export function isPortListening(port: number, requireProof = false): boolean {
  try {
    const output = rtExecSync('ss', ['-ltn'], { timeout: 5000 })
    return new RegExp(`:${port}\\b`).test(output)
  } catch {
    try {
      if (!requireProof) {
        return rtExecSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { timeout: 5000 }).includes('LISTEN')
      }
      // 单端口 lsof 无匹配也会非零退出。自动恢复需要成功枚举监听端口，区分空闲与探测失败。
      const output = rtExecSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { timeout: 5000 })
      return new RegExp(`:${port}\\s+\\(LISTEN\\)`).test(output)
    } catch {
      if (requireProof) throw new Error('无法确认运行环境中端口是否空闲')
      return false
    }
  }
}
