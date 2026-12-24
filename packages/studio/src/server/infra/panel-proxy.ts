import { type IncomingMessage, type ServerResponse, request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import type { Duplex } from 'node:stream'
import { protectedManagementRequest, sameManagementOrigin } from '@superagent-studio/agent-host/remote/management/preview-http'

export interface ParsedPanelRoute {
  profile: string
  prefix: string
  upstreamPath: string
  needsSlashRedirect: boolean
  redirectLocation?: string
}

export function parsePanelRoute(rawUrl: string): ParsedPanelRoute | null {
  const url = new URL(rawUrl || '/', 'http://127.0.0.1')
  if (!url.pathname.startsWith('/panel/')) return null
  const rest = url.pathname.slice('/panel/'.length)
  const slash = rest.indexOf('/')
  const rawName = slash === -1 ? rest : rest.slice(0, slash)
  if (!rawName) return null
  let profile: string
  try {
    profile = decodeURIComponent(rawName)
  } catch {
    return null
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(profile) || profile.includes('..')) {
    return null
  }
  const prefix = `/panel/${encodeURIComponent(profile)}`
  if (slash === -1) {
    return {
      profile,
      prefix,
      upstreamPath: `/${url.search}`,
      needsSlashRedirect: true,
      redirectLocation: `${prefix}/${url.search}`,
    }
  }
  const subPath = rest.slice(slash) || '/'
  return {
    profile,
    prefix,
    upstreamPath: `${subPath}${url.search}`,
    needsSlashRedirect: false,
  }
}

function buildClientShim(prefix: string): string {
  const p = JSON.stringify(prefix)
  return `<script>(()=>{const P=${p};const R=(u)=>{if(typeof u!=="string")return u;if(u.startsWith("/")&&!u.startsWith("//")&&!u.startsWith(P+"/")&&u!==P)return P+u;try{const x=new URL(u,location.href);const sameHost=(x.origin===location.origin)||((x.protocol==="ws:"||x.protocol==="wss:")&&x.host===location.host);if(sameHost&&x.pathname.startsWith("/")&&!x.pathname.startsWith(P+"/")&&x.pathname!==P){x.pathname=P+x.pathname;return x.toString()}}catch{}return u};const F=window.fetch;if(F){window.fetch=function(i,n){if(typeof i==="string")return F.call(this,R(i),n);if(i instanceof URL)return F.call(this,R(i.toString()),n);if(typeof Request!=="undefined"&&i instanceof Request){const u=R(i.url);if(u!==i.url)return F.call(this,new Request(u,i),n)}return F.call(this,i,n)}}const W=window.WebSocket;if(W){const PW=function(u,p){const n=R(typeof u==="string"?u:String(u));return p!==undefined?new W(n,p):new W(n)};PW.prototype=W.prototype;Object.assign(PW,W);window.WebSocket=PW}const E=window.EventSource;if(E){const PE=function(u,c){return new E(R(typeof u==="string"?u:String(u)),c)};PE.prototype=E.prototype;Object.assign(PE,E);window.EventSource=PE}})()</script>`
}

function rewriteUpstreamHeaders(req: IncomingMessage, port: number, prefix: string, forceIdentity: boolean): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    out[key] = value
  }
  const targetHost = `127.0.0.1:${port}`
  out.host = targetHost
  if (out.origin !== undefined) {
    out.origin = `http://${targetHost}`
  }
  if (typeof out.referer === 'string') {
    out.referer = out.referer
      .replace(/^https?:\/\/[^/]+/i, `http://${targetHost}`)
      .replace(new RegExp(`^(http://${targetHost.replace(/\./g, '\\.')})${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|$|\\?)`), '$1')
  }
  if (forceIdentity) {
    out['accept-encoding'] = 'identity'
  }
  return out
}

function rewriteLocation(location: string, port: number, prefix: string): string {
  const escapedPort = String(port)
  const localOriginRe = new RegExp(`^http://(?:127\\.0\\.0\\.1|localhost):${escapedPort}(?=/|$|\\?)`, 'i')
  let next = location
  if (localOriginRe.test(next)) {
    next = next.replace(localOriginRe, '') || '/'
  }
  if (next.startsWith('/') && !next.startsWith('//') && !next.startsWith(`${prefix}/`) && next !== prefix) {
    return `${prefix}${next}`
  }
  return next
}

function rewriteSetCookie(cookies: string | string[], prefix: string): string[] {
  const list = Array.isArray(cookies) ? cookies : [cookies]
  return list.map(cookie => {
    if (/;\s*path=/i.test(cookie)) {
      return cookie.replace(/;\s*path=[^;]*/i, `; Path=${prefix}`)
    }
    return `${cookie}; Path=${prefix}`
  })
}

export function proxyPanelHttp(
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
  prefix: string,
  upstreamPath: string,
): void {
  const wantsHtml = req.method === 'GET' && String(req.headers.accept ?? '').includes('text/html')
  const management = upstreamPath.split('?', 1)[0] === '/orchestrator/preview'
  if (management && !sameManagementOrigin(req)) {
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: '需要同源管理请求' }))
    return
  }
  const headers = rewriteUpstreamHeaders(req, port, prefix, wantsHtml)
  // The upstream sees a loopback socket even when Studio serves a remote browser.
  if (management && !protectedManagementRequest(req)) headers['x-studio-insecure-panel'] = '1'
  const proxyReq = httpRequest(
    {
      hostname: '127.0.0.1',
      port,
      method: req.method,
      path: upstreamPath,
      headers,
    },
    proxyRes => {
      const contentType = String(proxyRes.headers['content-type'] ?? '')
      const isHtml = contentType.toLowerCase().includes('text/html')
      const resHeaders: Record<string, string | string[]> = {}
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        if (v === undefined) continue
        const lower = k.toLowerCase()
        if (lower === 'location' && typeof v === 'string') {
          resHeaders[k] = rewriteLocation(v, port, prefix)
        } else if (lower === 'set-cookie') {
          resHeaders[k] = rewriteSetCookie(v, prefix)
        } else if (isHtml && (lower === 'content-length' || lower === 'content-encoding' || lower === 'transfer-encoding')) {
          continue
        } else {
          resHeaders[k] = v
        }
      }

      if (isHtml) {
        const chunks: Buffer[] = []
        proxyRes.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        proxyRes.on('end', () => {
          let raw = Buffer.concat(chunks).toString('utf8')
          // Browsers omit cookies for manifests even on the same origin. Only the
          // DSH shell's own relative manifest needs the scoped panel session.
          if (upstreamPath.split('?', 1)[0] === '/') {
            raw = raw.replace(/<link\b[^>]*>/gi, link => {
              if (!/\srel=["']manifest["']/i.test(link) || !/\shref=["'](?:\.\/)?manifest\.webmanifest["']/i.test(link)) return link
              return link.replace(/\scrossorigin(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?/i, '').replace(/^<link/i, '<link crossorigin="use-credentials"')
            })
          }
          const shim = buildClientShim(prefix)
          const injected = /<head\b[^>]*>/i.test(raw)
            ? raw.replace(/<head\b[^>]*>/i, match => `${match}${shim}`)
            : `${shim}${raw}`
          const buf = Buffer.from(injected, 'utf8')
          resHeaders['content-length'] = String(buf.length)
          res.writeHead(proxyRes.statusCode ?? 200, proxyRes.statusMessage, resHeaders)
          res.end(buf)
        })
        return
      }

      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.statusMessage, resHeaders)
      proxyRes.pipe(res)
    },
  )

  proxyReq.on('error', err => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end(`DSH profile on 127.0.0.1:${port} is unavailable: ${err.message}\n`)
    } else if (!res.destroyed) {
      res.destroy()
    }
  })

  req.on('aborted', () => proxyReq.destroy())
  res.once('close', () => { if (!res.writableFinished) proxyReq.destroy() })
  req.pipe(proxyReq)
}

export function proxyPanelUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  port: number,
  upstreamPath: string,
): void {
  const targetHost = `127.0.0.1:${port}`
  const upstream = netConnect(port, '127.0.0.1', () => {
    const lines: string[] = [`${req.method ?? 'GET'} ${upstreamPath} HTTP/1.1`]
    let sawHost = false
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i]
      const value = req.rawHeaders[i + 1]
      const lower = name.toLowerCase()
      if (lower === 'host') {
        lines.push(`Host: ${targetHost}`)
        sawHost = true
      } else if (lower === 'origin') {
        lines.push(`Origin: http://${targetHost}`)
      } else {
        lines.push(`${name}: ${value}`)
      }
    }
    if (!sawHost) lines.push(`Host: ${targetHost}`)
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
    if (head.length > 0) upstream.write(head)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })

  const cleanup = () => {
    if (!socket.destroyed) socket.destroy()
    if (!upstream.destroyed) upstream.destroy()
  }
  upstream.on('error', () => {
    if (!socket.destroyed) {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
    }
    cleanup()
  })
  socket.on('error', cleanup)
  upstream.on('close', () => {
    if (!socket.destroyed) socket.destroy()
  })
  socket.on('close', () => {
    if (!upstream.destroyed) upstream.destroy()
  })
}
