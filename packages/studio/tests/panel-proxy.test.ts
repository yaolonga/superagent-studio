import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { connect as netConnect } from 'node:net'
import { serveManagementPreview } from '@superagent-studio/agent-host/remote/management/preview-http'
import { describe, expect, it } from 'vitest'
import { parsePanelRoute, proxyPanelHttp, proxyPanelUpgrade } from '../src/server/infra/panel-proxy.js'

describe('parsePanelRoute', () => {
  it('parses panel subpaths and flags missing trailing slash', () => {
    expect(parsePanelRoute('/panel/demo?token=abc')).toEqual({
      profile: 'demo',
      prefix: '/panel/demo',
      upstreamPath: '/?token=abc',
      needsSlashRedirect: true,
      redirectLocation: '/panel/demo/?token=abc',
    })
    expect(parsePanelRoute('/panel/demo/orchestrator/api/state?x=1')).toEqual({
      profile: 'demo',
      prefix: '/panel/demo',
      upstreamPath: '/orchestrator/api/state?x=1',
      needsSlashRedirect: false,
    })
  })

  it('rejects invalid or non-panel paths', () => {
    expect(parsePanelRoute('/api/overview')).toBeNull()
    expect(parsePanelRoute('/panel/..%2Fetc/passwd')).toBeNull()
    expect(parsePanelRoute('/panel/')).toBeNull()
  })
})

describe('single-port panel-proxy HTTP and WebSocket forwarding', () => {
  it('rewrites Host/Origin/Location/Set-Cookie, injects HTML shim, and tunnels Upgrade', async () => {
    const upstream = createServer((req, res) => {
      if (req.url?.startsWith('/orchestrator/preview?')) {
        void serveManagementPreview(req, res, new URL(req.url, 'http://localhost'), async () => ({ secure: true }),
          async ({ command }) => ({ ok: true, value: { received: command.action } }))
        return
      }
      if (req.url === '/?token=tok123') {
        res.writeHead(303, {
          location: '/',
          'referrer-policy': 'no-referrer',
          'set-cookie': 'dsh-sid=xyz; Path=/; HttpOnly',
        })
        res.end()
        return
      }
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><head><base href="./"><link rel="manifest" href="./manifest.webmanifest" />' +
          '<link rel="stylesheet" href="./style.css"><link rel="manifest" href="https://other.example.test/manifest.webmanifest"></head><body>ok</body></html>')
        return
      }
      if (req.url === '/orchestrator/api/state') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            host: req.headers.host,
            origin: req.headers.origin ?? null,
            xOrch: req.headers['x-orchestrator-request'] ?? null,
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    upstream.on('upgrade', (req, socket) => {
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Seen-Url: ${req.url}\r\nX-Seen-Host: ${req.headers.host}\r\nX-Seen-Origin: ${req.headers.origin}\r\n\r\nhello-ws`,
      )
      socket.end()
    })

    const upstreamPort = await new Promise<number>(resolve => {
      upstream.listen(0, '127.0.0.1', () => {
        const addr = upstream.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })

    const gateway = createServer((req, res) => {
      const parsed = parsePanelRoute(req.url ?? '/')
      if (!parsed) {
        res.writeHead(404)
        res.end()
        return
      }
      proxyPanelHttp(req, res, upstreamPort, parsed.prefix, parsed.upstreamPath)
    })
    gateway.on('upgrade', (req, socket, head) => {
      const parsed = parsePanelRoute(req.url ?? '/')
      if (!parsed) return socket.destroy()
      proxyPanelUpgrade(req, socket, head, upstreamPort, parsed.upstreamPath)
    })

    const gwPort = await new Promise<number>(resolve => {
      gateway.listen(0, '127.0.0.1', () => {
        const addr = gateway.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })

    try {
      // 1. Login redirect & cookie path scoping
      const login = await fetch(`http://127.0.0.1:${gwPort}/panel/demo/?token=tok123`, { redirect: 'manual' })
      expect(login.status).toBe(303)
      expect(login.headers.get('location')).toBe('/panel/demo/')
      expect(login.headers.get('referrer-policy')).toBe('no-referrer')
      const setCookie = login.headers.getSetCookie?.()[0] ?? ''
      expect(setCookie).toContain('Path=/panel/demo')

      // 2. HTML root injects fetch/WS rewrite shim
      const htmlRes = await fetch(`http://127.0.0.1:${gwPort}/panel/demo/`, {
        headers: { accept: 'text/html' },
      })
      expect(htmlRes.status).toBe(200)
      const html = await htmlRes.text()
      expect(html).toContain('const P="/panel/demo"')
      expect(html).toContain('<base href="./">')
      expect(html).toContain('<link crossorigin="use-credentials" rel="manifest" href="./manifest.webmanifest" />')
      expect(html.match(/use-credentials/g)).toHaveLength(1)

      // 3. API request rewrites Host & Origin to upstream loopback
      const apiRes = await fetch(`http://127.0.0.1:${gwPort}/panel/demo/orchestrator/api/state`, {
        headers: {
          origin: `http://127.0.0.1:${gwPort}`,
          'x-orchestrator-request': '1',
        },
      })
      expect(apiRes.status).toBe(200)
      const body = (await apiRes.json()) as { host: string; origin: string; xOrch: string }
      expect(body.host).toBe(`127.0.0.1:${upstreamPort}`)
      expect(body.origin).toBe(`http://127.0.0.1:${upstreamPort}`)
      expect(body.xOrch).toBe('1')

      // Validate the browser's origin before the local panel rewrites it to loopback.
      const origin = 'http://127.0.0.1:' + gwPort
      const page = origin + '/panel/demo/orchestrator/preview?nodeId=test&connection=' + randomUUID()
      const headers = { origin, 'x-orchestrator-request': '1', 'content-type': 'application/json' }
      const post = (action: string, extra = {}) => fetch(page, { method: 'POST', headers: { ...headers, ...extra },
        body: JSON.stringify({ action, providerId: 'codex' }) })
      expect(await (await post('modelProvider.get')).json()).toEqual({ received: 'modelProvider.get' })
      expect((await post('config.get', { origin: 'https://other.example.test' })).status).toBe(403)
      const forwarded = { 'x-forwarded-for': '192.0.2.1' }
      expect((await post('modelProvider.get', forwarded)).status).toBe(403)
      expect((await post('config.get', forwarded)).status).toBe(200)
      expect(await (await fetch(page + '&resource=status', { headers: { ...headers, ...forwarded } })).json()).toEqual({ secure: false })
      const script = await fetch(page + '&asset=xterm.js')
      expect(script.headers.get('content-type')).toContain('javascript')
      expect((await script.text()).length).toBeGreaterThan(1000)

      // 4. WebSocket upgrade strips prefix and rewrites Host & Origin
      const wsPayload = await new Promise<string>((resolve, reject) => {
        const sock = netConnect(gwPort, '127.0.0.1', () => {
          sock.write(
            `GET /panel/demo/ws/mux HTTP/1.1\r\nHost: 127.0.0.1:${gwPort}\r\nOrigin: http://127.0.0.1:${gwPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
          )
        })
        let data = ''
        sock.on('data', chunk => {
          data += chunk.toString('utf8')
        })
        sock.on('end', () => resolve(data))
        sock.on('error', reject)
      })
      expect(wsPayload).toContain('101 Switching Protocols')
      expect(wsPayload).toContain('X-Seen-Url: /ws/mux')
      expect(wsPayload).toContain(`X-Seen-Host: 127.0.0.1:${upstreamPort}`)
      expect(wsPayload).toContain(`X-Seen-Origin: http://127.0.0.1:${upstreamPort}`)
      expect(wsPayload).toContain('hello-ws')
    } finally {
      await new Promise<void>(resolve => gateway.close(() => resolve()))
      await new Promise<void>(resolve => upstream.close(() => resolve()))
    }
  })
})
