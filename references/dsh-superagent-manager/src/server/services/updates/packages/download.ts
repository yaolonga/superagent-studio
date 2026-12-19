import { execFile } from 'node:child_process'
import { isIP } from 'node:net'
import { promisify } from 'node:util'

const exec = promisify(execFile)
export interface BoundedDownloadOptions {
  headers?: Record<string, string>
  allowHttpLoopback?: boolean
  unavailableMessage?: string
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return (
    host === 'localhost' ||
    (isIP(host) === 6 && host === '::1') ||
    (isIP(host) === 4 && Number(host.split('.')[0]) === 127)
  )
}

function validateDownloadUrl(value: string, allowHttpLoopback: boolean): URL {
  const target = new URL(value)
  const allowedProtocol =
    target.protocol === 'https:' ||
    (allowHttpLoopback && target.protocol === 'http:' && isLoopback(target.hostname))
  if (!allowedProtocol || target.username || target.password || target.hash)
    throw new Error('下载地址必须使用安全的 HTTPS 地址')
  return target
}

async function fetchBytes(url: string, maxBytes: number, options: BoundedDownloadOptions): Promise<Buffer> {
  let target = validateDownloadUrl(url, options.allowHttpLoopback ?? false)
  const signal = AbortSignal.timeout(90_000)
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(target.href, {
      headers: { 'User-Agent': 'dsh-superagent-manager', ...options.headers },
      signal,
      redirect: 'manual',
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (redirects >= 5) throw new Error('下载重定向次数超过上限')
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (!location) throw new Error('下载重定向缺少目标地址')
      try {
        target = validateDownloadUrl(new URL(location, target).href, options.allowHttpLoopback ?? false)
      } catch {
        throw new Error('下载重定向必须使用安全的 HTTPS 地址')
      }
      continue
    }
    if (!response.ok) throw new Error(`下载失败（HTTP ${response.status}）`)
    const length = response.headers.get('content-length')
    if (length && Number(length) > maxBytes) throw new Error('下载内容超过大小上限')
    if (!response.body) throw new Error('下载内容为空')
    const reader = response.body.getReader()
    const parts: Buffer[] = []
    let size = 0
    try {
      while (true) {
        const part = await reader.read()
        if (part.done) break
        size += part.value.length
        if (size > maxBytes) throw new Error('下载内容超过大小上限')
        parts.push(Buffer.from(part.value))
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    return Buffer.concat(parts)
  }
}

export async function downloadPackageBytes(
  url: string,
  maxBytes: number,
  proxy?: string,
  options: BoundedDownloadOptions = {},
): Promise<Buffer> {
  const initial = validateDownloadUrl(url, options.allowHttpLoopback ?? false)
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('下载大小上限不合法')
  if (proxy && !/^(https?|socks5h?):\/\/[^\s]+$/i.test(proxy)) throw new Error('更新代理地址格式不合法')
  if (!proxy) {
    try {
      return await fetchBytes(initial.href, maxBytes, options)
    } catch (error: any) {
      // HTTP / 体积校验失败不通过另一个传输绕过；只对网络不可用使用本机 curl。
      if (/HTTP |大小上限|内容为空|重定向|安全的 HTTPS|下载大小上限/.test(String(error?.message))) throw error
    }
  }
  try {
    const protocols = initial.protocol === 'http:' ? 'https,http' : 'https'
    const args = [
      '--fail',
      '--silent',
      '--show-error',
      '--location',
      '--max-redirs',
      '5',
      '--proto',
      `=${protocols}`,
      '--proto-redir',
      '=https',
      '--max-time',
      '120',
      '--max-filesize',
      String(maxBytes),
      '--header',
      'User-Agent: dsh-superagent-manager',
    ]
    if (options.headers) {
      for (const [name, value] of Object.entries(options.headers)) args.push('--header', `${name}: ${value}`)
    }
    if (proxy) args.push('--proxy', proxy)
    args.push(initial.href)
    const result = await exec(process.platform === 'win32' ? 'curl.exe' : 'curl', args, {
      encoding: 'buffer',
      timeout: 125_000,
      maxBuffer: maxBytes + 1024,
      windowsHide: true,
    })
    if (result.stdout.length > maxBytes) throw new Error('too large')
    return result.stdout
  } catch {
    throw new Error(options.unavailableMessage ?? '无法下载更新文件，请检查宿主机网络、curl 和代理设置')
  }
}
