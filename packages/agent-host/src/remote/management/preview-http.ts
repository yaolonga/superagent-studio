import type { IncomingMessage, ServerResponse } from 'node:http'
import { previewQuery, type ManagementPreviewQuery } from '@superagent-studio/contracts/management-preview'
import { renderPage } from './ui/page.ts'

type ReadPreview = (query: ManagementPreviewQuery, signal: AbortSignal) => Promise<unknown>
let html: string | undefined

/** Call only behind the control plane's own authorization. Never execute or relay remote HTML. */
export async function serveManagementPreview(req: IncomingMessage, res: ServerResponse, url: URL, read: ReadPreview) {
  function reply(status: number, data?: unknown) {
    if (res.destroyed) return true
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end(JSON.stringify(data))
    return true
  }
  if (req.method !== 'GET') return reply(405, { error: '仅支持查看' })
  const query = Object.fromEntries(url.searchParams)
  const page = !url.searchParams.has('resource')
  const parsed = previewQuery.safeParse(page ? { ...query, resource: 'status' } : query)
  if (!parsed.success || url.searchParams.size !== Object.keys(query).length) return reply(400, { error: '管理页参数有误' })
  if (page) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" })
    res.end(html ??= renderPage(true))
    return true
  }
  if (req.headers['x-orchestrator-request'] !== '1') return reply(403, { error: '需要同源管理请求' })
  const controller = new AbortController()
  const cancel = () => controller.abort()
  res.once('close', cancel)
  try {
    return reply(200, await read(parsed.data, controller.signal))
  } catch (error) {
    return error instanceof Error && error.name === 'PreviewConnectionChanged'
      ? reply(409, { error: '节点连接已变化' }) : reply(502, { error: '节点预览暂不可用' })
  } finally { res.off('close', cancel) }
}
