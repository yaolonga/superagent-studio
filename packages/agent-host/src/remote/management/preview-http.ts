import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { MANAGEMENT_ACTION_BYTES, managementCommand, managementTarget, previewResource, sensitiveManagementAction,
  type ManagementActionQuery, type ManagementPreviewQuery, type ManagementReply } from '@superagent-studio/contracts/management-preview'
import { renderPage } from './ui/page.ts'
import { xtermCss, xtermFitJs, xtermJs } from './ui/xterm-assets.ts'

type ReadPreview = (query: ManagementPreviewQuery, signal: AbortSignal) => Promise<unknown>
type Act = (query: ManagementActionQuery, signal: AbortSignal) => Promise<ManagementReply>
const assets = new Map([['xterm.js', xtermJs], ['xterm-addon-fit.js', xtermFitJs], ['xterm.css', xtermCss]])
const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
let html: string | undefined

function loopback(address: string) {
  return address === '::1' || (isIP(address) === 4 && address.startsWith('127.'))
}

/** Forwarded headers can only deny privileges. Never infer TLS from an untrusted header. */
export function protectedManagementRequest(req: IncomingMessage): boolean {
  if (req.headers['x-studio-insecure-panel'] || req.headers.forwarded || req.headers['x-forwarded-for'] || req.headers['x-forwarded-proto']) return false
  if (!req.socket) return false
  if ('encrypted' in req.socket && req.socket.encrypted === true) return true
  if (!loopback((req.socket.remoteAddress ?? '').replace(/^::ffff:/, ''))) return false
  try {
    const hostname = new URL('http://' + req.headers.host).hostname.replace(/^\[|\]$/g, '')
    return hostname === 'localhost' || loopback(hostname)
  } catch { return false }
}

export function sameManagementOrigin(req: IncomingMessage) {
  const site = req.headers['sec-fetch-site']
  const origin = req.headers.origin
  const tls = req.socket && 'encrypted' in req.socket && req.socket.encrypted === true
  return (!site || site === 'same-origin' || site === 'none') && (!origin || origin === 'https://' + req.headers.host
    || (!tls && origin === 'http://' + req.headers.host))
}

async function readCommand(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const bytes = Buffer.from(chunk)
      size += bytes.length
      if (size > MANAGEMENT_ACTION_BYTES) { req.resume(); return }
      chunks.push(bytes)
    }
    return managementCommand.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).data
  } catch { return }
}

/** Call only behind the control plane's own authorization. Never execute or relay remote HTML. */
export async function serveManagementPreview(req: IncomingMessage, res: ServerResponse, url: URL, read: ReadPreview, act?: Act) {
  function reply(status: number, data?: unknown) {
    if (res.destroyed) return true
    res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(data))
    return true
  }
  const post = req.method === 'POST'
  if (req.method !== 'GET' && !(post && act && req.headers['content-type']?.split(';')[0]?.trim() === 'application/json')) {
    return reply(405, { error: '不支持的管理请求' })
  }
  if (!sameManagementOrigin(req)) return reply(403, { error: '需要同源管理请求' })
  const query = Object.fromEntries(url.searchParams)
  const { asset, resource, ...binding } = query
  const target = managementTarget.safeParse(binding)
  if (!target.success || url.searchParams.size !== Object.keys(query).length
    || (asset !== undefined && resource !== undefined) || (post && (asset !== undefined || resource !== undefined))) {
    return reply(400, { error: '管理页参数有误' })
  }
  if (asset !== undefined) {
    const data = assets.get(asset)
    if (!data) return reply(400, { error: '管理页资源有误' })
    res.writeHead(200, { ...headers, 'content-type': asset.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' })
    res.end(data)
    return true
  }
  if (!post && resource === undefined) {
    res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" })
    res.end(html ??= renderPage(true))
    return true
  }
  if (req.headers['x-orchestrator-request'] !== '1') return reply(403, { error: '需要同源管理请求' })
  const controller = new AbortController()
  const cancel = () => controller.abort()
  res.once('close', cancel)
  try {
    if (post && act) {
      const command = await readCommand(req)
      if (!command) return reply(400, { error: '管理请求参数有误或内容过大' })
      if (sensitiveManagementAction(command.action) && !protectedManagementRequest(req)) {
        return reply(403, { error: 'CLI 登录和模型 Provider 需通过本机地址或 HTTPS 访问管理页。' })
      }
      const result = await act({ ...target.data, command }, controller.signal)
      if (result.ok) return reply(200, result.value)
      return reply({ denied: 403, invalid: 400, busy: 429, failed: 422 }[result.code], { error: result.message })
    }
    const parsed = previewResource.safeParse(resource)
    if (!parsed.success) return reply(400, { error: '管理页参数有误' })
    const value = await read({ ...target.data, resource: parsed.data }, controller.signal)
    if (parsed.data === 'status' && value && typeof value === 'object' && !protectedManagementRequest(req)) {
      return reply(200, { ...value, secure: false })
    }
    return reply(200, value)
  } catch (error) {
    return error instanceof Error && error.name === 'PreviewConnectionChanged'
      ? reply(409, { error: '节点连接已变化' }) : reply(502, { error: post ? '未能确认节点操作结果，请刷新后检查。' : '节点预览暂不可用' })
  } finally { res.off('close', cancel) }
}
