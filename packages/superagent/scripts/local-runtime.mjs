import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ownsProfilePort } from './profile-proxy.mjs'

const [action, root, profile, port, distro, user] = process.argv.slice(2)
const read = file => JSON.parse(readFileSync(join(root, file), 'utf8'))

async function call(localPort, path, headers, method = 'GET', body) {
  const response = await fetch(`http://127.0.0.1:${localPort}${path}`, {
    method, headers: { ...headers, 'content-type': 'application/json' }, redirect: 'error',
    signal: AbortSignal.timeout(method === 'POST' ? 420_000 : 10_000), body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`${path} 返回 HTTP ${response.status}`)
  return response.json()
}

function manager(path, method, body) {
  const token = readFileSync(join(root, 'state/token'), 'utf8').trim()
  return call(read('config/server.json').port, path, { cookie: `pm-token=${token}` }, method, body)
}

async function checkHub() {
  const config = JSON.parse(readFileSync(new URL('../agent-host.config.json', import.meta.url), 'utf8'))
  if (!config.hub?.endpointUrl || config.hub.enabled === false) throw new Error('本机 AgentHost 未启用 Hub')
  for (let attempt = 0; attempt < 20; attempt++) {
    const { nodes } = await manager('/api/execution-hub')
    if (nodes.some(node => node.nodeId === config.nodeId && node.nodeConnected)) {
      console.log('已确认本机 AgentHost 连接到 SuperAgent Studio Hub')
      return
    }
    await delay(500)
  }
  throw new Error('SuperAgent Studio Hub 尚未检测到本机 AgentHost，请检查节点配置')
}

async function controlProfile() {
  const entry = read('state/profile-lifecycle.json').profiles[profile]
  const panelPort = entry?.identity?.port
  if (!panelPort || entry.identity.profile !== profile) throw new Error(`SuperAgent Studio 中找不到 ${profile} 的运行记录`)
  const panel = (path, method, body) => call(panelPort, `/orchestrator/api/${path}`, { 'x-orchestrator-request': '1' }, method, body)
  const running = await ownsProfilePort(distro, user, profile, panelPort)
  if (!running && (entry.desired !== 'stopped' || action === 'enable-listener')) throw new Error(`未能确认 ${profile} 的面板监听进程`)
  const state = running ? await panel('state') : undefined
  if (running && action !== 'enable-listener' && (state.load?.running !== 0 || state.load.queued !== 0)) {
    throw new Error(`${profile} 存在运行中或排队任务，暂不重启`)
  }
  if (action === 'check-idle') return
  if (action === 'restart') {
    const result = await manager(`/api/profile/${profile}/service`, 'POST', { action: running ? 'restart' : 'start' })
    if (!result.ok || !await ownsProfilePort(distro, user, profile, panelPort) ||
        !['ready', 'paused'].includes((await panel('state')).health?.runtime?.state)) {
      throw new Error(`${profile} 启动未确认，请在 SuperAgent Studio 检查运行状态`)
    }
    console.log(`${profile} 已${running ? '重启' : '启动'}并通过运行状态检查`)
    return
  }
  if (action !== 'enable-listener') throw new Error('未知的本地运行操作')
  const { value, revision } = (await panel('settings')).blocks.executor
  const remote = value.remoteServer
  if (!remote || remote.port !== Number(port) || !(remote.tokens?.length || remote.nodeCredentials?.length)) {
    throw new Error(`请先在 ${profile} 配置端口 ${port} 和直连接入凭据`)
  }
  if (remote.serverEnabled === true && remote.host === '127.0.0.1') return
  if (state.setup?.problem || !['ready', 'paused'].includes(state.health?.runtime?.state)) {
    throw new Error(`请先让 ${profile} 完成初始化`)
  }
  if (await ownsProfilePort(distro, user, profile, port)) return
  if (remote.serverEnabled === undefined && remote.clientEnabled === undefined) {
    remote.clientEnabled = remote.enabled === true && remote.mode === 'client' && !remote.hub?.enabled
  }
  remote.host = '127.0.0.1'
  remote.serverEnabled = true
  const result = await panel('settings/executor', 'PUT', { value, revision })
  if (!result.saved || result.restarting) throw new Error('Profile 监听设置尚未生效，请检查 Profile 状态')
  console.log(`已为 ${profile} 启用回环直连，保留原 Hub 和客户端设置`)
  for (let attempt = 0; attempt < 12; attempt++) {
    if (await ownsProfilePort(distro, user, profile, port)) return
    await delay(500)
  }
  throw new Error('Profile 已保存设置，但未检测到对应的监听端口')
}

try {
  if (action === 'check-hub') await checkHub()
  else await controlProfile()
} catch (error) {
  console.error(error instanceof SyntaxError ? '本地配置或响应格式无效' : error.message)
  process.exitCode = 1
}
