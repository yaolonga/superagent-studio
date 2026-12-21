import { fork, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, unlinkSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const [command, ...args] = process.argv.slice(2)
const cli = fileURLToPath(new URL('../dist/server/cli.mjs', import.meta.url))
const key = createHash('sha256').update(JSON.stringify([homedir(), cli])).digest('hex').slice(0, 24)
const name = `superagent-studio-${key}`
const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`)

async function stop() {
  const socket = createConnection(pipe)
  socket.setTimeout(15_000, () => socket.destroy(new Error('等待 Studio 停止超时')))
  try {
    await once(socket, 'connect')
  } catch (error) {
    if (error.code === 'ENOENT') return false
    if (error.code !== 'ECONNREFUSED' || process.platform === 'win32') throw error
    const entry = lstatSync(pipe)
    if (!entry.isSocket() || entry.uid !== process.getuid()) throw error
    unlinkSync(pipe)
    return false
  }
  socket.write('stop\n')
  let reply = ''
  for await (const chunk of socket) reply += chunk
  if (reply !== 'stopped') throw new Error('无法确认旧 Studio 已停止')
  return true
}

async function supervise() {
  const control = createServer().listen(pipe)
  await once(control, 'listening')
  const child = fork(cli, ['start', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  control.on('connection', (socket) => {
    socket.on('error', () => {})
    socket.setTimeout(15_000, () => socket.destroy())
    socket.once('data', (request) => {
      if (request.toString() !== 'stop\n' || !child.connected) return socket.destroy()
      child.once('exit', () => socket.end('stopped'))
      child.send({ type: 'manager-stop' }, () => {})
    })
  })

  let failure = 'Studio 启动失败，请用 npm start 检查启动参数和运行环境'
  const timeout = setTimeout(() => {
    failure = 'Studio 启动超时'
    if (child.connected) child.send({ type: 'manager-stop' }, () => {})
    setTimeout(() => child.kill('SIGKILL'), 8_000).unref()
  }, 60_000)
  child.once('exit', () => {
    clearTimeout(timeout)
    control.close()
    if (process.connected) process.send({ error: failure })
  })
  child.stderr.on('data', (chunk) => {
    if (chunk.includes('EADDRINUSE')) failure = 'Studio 监听端口被占用，请确认原实例是否由 npm start 启动'
  })
  const output = createInterface({ input: child.stdout })
  output.on('line', async (line) => {
    const address = /^SuperAgent Studio: (http:\/\/[^/?]+)\//.exec(line)?.[1]
    if (!process.connected || !address) return
    const response = await fetch(address, {
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null)
    await response?.body?.cancel().catch(() => {})
    if (response?.status !== 401 || !process.connected) return
    clearTimeout(timeout)
    process.send({ address })
  })
}

async function start() {
  const check = spawnSync(process.execPath, [cli, 'start', ...args, '--help'], {
    windowsHide: true,
    stdio: 'ignore',
  })
  if (check.status !== 0 || args.includes('--print-token')) throw new Error('请使用 superagent-studio start 的启动参数')
  await stop()
  const worker = fork(new URL(import.meta.url), ['supervise', ...args], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  })
  const [result] = await Promise.race([once(worker, 'message'), once(worker, 'exit')])
  if (worker.connected) worker.disconnect()
  worker.unref()
  if (!result?.address) throw new Error(result?.error ?? '无法启动后台 Studio')
  console.log(`SuperAgent Studio 已启动 ${result.address}`)
}

try {
  if (command === 'supervise' && process.send) await supervise()
  else if (command === 'start') await start()
  else if (command === 'stop') console.log((await stop()) ? 'Studio 已停止' : '当前仓库未启动后台 Studio')
  else throw new Error('请使用 npm run build:start 或 npm run studio:stop')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
