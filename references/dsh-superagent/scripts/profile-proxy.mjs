import { execFile, fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { createConnection, createServer as createPipeServer, isIPv4 } from 'node:net'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const path = '/ws/nodes'
const upgradeHeaders = { Connection: 'Upgrade', Upgrade: 'websocket' }

function requiresAuth(port) {
  return new Promise(resolve => {
    const probe = request({ host: '127.0.0.1', port, path, headers: upgradeHeaders, agent: false })
    probe.setTimeout(2500, () => probe.destroy())
    probe.on('error', () => resolve(false))
    probe.on('upgrade', (_, socket) => { socket.destroy(); resolve(false) })
    probe.on('response', response => {
      response.destroy()
      resolve(response.statusCode === 401)
    })
    probe.end()
  })
}

export function createProfileProxy({ allowedHost, targetPort, verifyTarget = async () => true }) {
  const server = createServer((_, response) => response.writeHead(404).end())
  server.maxConnections = 32
  server.on('connection', socket => {
    if (socket.remoteAddress !== allowedHost) socket.destroy()
  })
  server.ready = async () => await verifyTarget() && await requiresAuth(targetPort)
  server.connections63 = 0
  server.on('upgrade', async (incoming, client, head) => {
    client.on('error', () => client.destroy())
    const reject = code => client.end(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`)
    if (client.remoteAddress !== allowedHost || incoming.method !== 'GET' || incoming.url !== path ||
      incoming.headers.upgrade?.toLowerCase() !== 'websocket') return reject('404 Not Found')
    if (!await server.ready().catch(() => false)) return reject('503 Service Unavailable')
    if (client.destroyed) return
    const headers = { ...upgradeHeaders }
    for (const name of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'authorization']) {
      if (incoming.headers[name]) headers[name] = incoming.headers[name]
    }
    const upstream = request({ host: '127.0.0.1', port: targetPort, path, headers, agent: false })
    upstream.setTimeout(5000, () => upstream.destroy())
    client.once('close', () => upstream.destroy())
    upstream.on('error', () => reject('502 Bad Gateway'))
    upstream.on('response', response => {
      response.destroy()
      reject(response.statusCode === 401 ? '401 Unauthorized' : '502 Bad Gateway')
    })
    upstream.on('upgrade', (response, backend, initial) => {
      backend.on('error', () => backend.destroy())
      if (client.destroyed) return backend.destroy()
      backend.setTimeout(0)
      client.setTimeout(0)
      server.connections63++
      client.once('close', () => { server.connections63--; backend.destroy() })
      backend.once('close', () => client.destroy())
      const handshake = ['HTTP/1.1 101 Switching Protocols']
      for (const [name, value] of Object.entries(response.headers)) handshake.push(`${name}: ${value}`)
      client.write(handshake.join('\r\n') + '\r\n\r\n', 'latin1')
      if (initial.length) client.write(initial)
      if (head.length) backend.write(head)
      client.pipe(backend).pipe(client)
    })
    upstream.end()
  })
  return server
}

const ownerCheck = `
import pathlib, re, subprocess, sys
port, profile = sys.argv[1:]
listeners = subprocess.check_output(['ss', '-Hlntp', 'sport = :' + port], text=True)
pids = set(re.findall(r'pid=(\\d+)', listeners))
if len(pids) != 1: sys.exit(1)
args = pathlib.Path('/proc', pids.pop(), 'cmdline').read_bytes().decode().split('\\0')
if '--profile=' + profile not in args and ('--profile', profile) not in zip(args, args[1:]): sys.exit(1)
`

export async function ownsProfilePort(distro, user, profile, port) {
  const args = ['-d', distro, '-u', user, '--exec', '/usr/bin/python3', '-c', ownerCheck, String(port), profile]
  return promisify(execFile)('wsl.exe', args, { windowsHide: true, timeout: 4000 }).then(() => true, () => false)
}

async function main([action, listenHost, allowedHost, port, distro, user, profile]) {
  if (process.platform !== 'win32' || !isIPv4(listenHost) || listenHost === '0.0.0.0' ||
      !isIPv4(allowedHost) || !/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535 ||
      !distro || !user || !profile) throw new Error('代理参数无效')
  const key = createHash('sha256').update(JSON.stringify([homedir(), import.meta.url])).digest('hex').slice(0, 24)
  const pipe = `\\\\.\\pipe\\dsh-profile-proxy-${key}`
  const config = JSON.stringify([listenHost, allowedHost, port, distro, user, profile])
  if (action === 'serve' && process.send) {
    const verifyTarget = () => ownsProfilePort(distro, user, profile, port)
    const proxy = createProfileProxy({ allowedHost, targetPort: Number(port), verifyTarget })
    proxy.listen(Number(port), listenHost)
    await once(proxy, 'listening')
    const control = createPipeServer(socket => {
      socket.on('error', () => socket.destroy())
      socket.setTimeout(10_000, () => socket.destroy())
      socket.once('data', async command => {
        if (command.toString() === 'stop') {
          proxy.close()
          control.close()
          return socket.end('{}', () => process.exit(0))
        }
        const ready = await proxy.ready().catch(() => false)
        socket.end(JSON.stringify({ pid: process.pid, config, ready, connections: proxy.connections63 }))
      })
    }).listen(pipe)
    await once(control, 'listening')
    process.send({ started: true })
    return
  }
  async function contact() {
    const socket = createConnection(pipe)
    socket.setTimeout(12_000, () => socket.destroy(new Error('代理控制超时')))
    try { await once(socket, 'connect') } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    socket.write(action === 'stop' ? 'stop' : 'status')
    let message = ''
    for await (const chunk of socket) message += chunk
    return JSON.parse(message)
  }
  let state = await contact()
  if (action === 'stop') return console.log(state ? '代理已停止' : '代理未运行')
  if (!state && action === 'ensure') {
    const worker = fork(new URL(import.meta.url), ['serve', ...JSON.parse(config)], {
      windowsHide: true, detached: true, stdio: 'ignore',
    })
    const [result] = await Promise.race([once(worker, 'message'), once(worker, 'exit')])
    if (worker.connected) worker.disconnect()
    worker.unref()
    if (!result?.started) throw new Error(`无法启动代理，请检查 Windows 网卡地址和端口 ${port} 是否可用`)
    state = await contact()
  }
  if (!state) throw new Error('代理未运行')
  if (state.config !== config) throw new Error('代理配置已变化，请先执行 -ProxyAction Stop 再启动')
  const deadline = Date.now() + (action === 'wait' ? 35_000 : 6_000)
  const waiting = () => action === 'wait' ? !state.connections : action === 'ensure' && !state.ready
  while (waiting() && Date.now() < deadline) {
    await delay(750)
    state = await contact()
    if (!state || state.config !== config) throw new Error('等待连接时代理已退出或配置改变')
  }
  if (action === 'wait' && !state.connections) throw new Error('63 服务已启动，但尚未建立直连，请检查防火墙、路由与接入凭据')
  console.log(`代理 PID ${state.pid}，端口 ${port}，${profile} 鉴权监听${state.ready ? '就绪' : '未就绪'}，63 已建立 ${state.connections} 条 WebSocket 连接`)
  if (!state.ready) process.exitCode = 2
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    if (process.send) process.send({ started: false }, () => process.exit(1))
    else { console.error(error.message); process.exitCode = 1 }
  })
}
