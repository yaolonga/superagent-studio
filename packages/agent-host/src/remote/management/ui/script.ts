import { cliIcons } from '../../../providers/shared/cli-presentation.ts'
import { agentConfigScript } from './agent-config.ts'
import { customSelectScript } from './custom-select.ts'
import { providerActionsScript } from './provider-actions.ts'
import { previewClient, startPreview } from './preview.ts'

export function pageScript(preview: boolean) {
  return String.raw`
const preview = ${preview}
const $ = id => document.getElementById(id)
const cliIcons = new Map(${JSON.stringify([...cliIcons])})
${preview ? previewClient : String.raw`
let config, addresses = []
let closed = false
async function request(path, method = 'GET', body, signal) {
  const response = await fetch(path, {
    method, signal, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const data = await response.json()
  if (!response.ok) throw Error(data.error?.message || data.error || response.statusText)
  return data
}
function providerRequest(action, id, body, signal) {
  const [method, suffix] = {
    'config.get': ['GET', 'config'], 'config.apply': ['PUT', 'config'],
    'modelProvider.get': ['GET', 'model-provider'], 'modelProvider.save': ['PUT', 'model-provider'],
    'modelProvider.fetch': ['POST', 'model-provider/fetch-models'], 'modelTest.run': ['POST', 'model-test'],
    'cli.install': ['POST', 'install'], 'cli.uninstall': ['POST', 'uninstall'],
  }[action]
  return request('/api/providers/' + encodeURIComponent(id) + '/' + suffix, method, body, signal)
}
function terminalAsset(name) { return '/assets/' + name }
function loginChannel(id, receive, fail) {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(scheme + '//' + location.host + '/ws/auth-terminal/' + encodeURIComponent(id))
  socket.addEventListener('message', event => {
    if (typeof event.data !== 'string') return
    let message
    try { message = JSON.parse(event.data) } catch { return }
    receive(message)
  })
  socket.addEventListener('close', event => {
    if (event.code !== 1000 && event.code !== 1001) fail('登录终端连接已关闭；请检查 AgentHost 是否仍在运行。')
  })
  socket.addEventListener('error', () => fail('无法连接登录终端，请刷新页面后重试。'))
  return {
    send: message => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)) },
    close: () => socket.close(1000, 'Dialog closed'),
  }
}
`}
function feedback(node, text, state = false) {
  node.textContent = text
  const kind = state === true || state === 'error' ? ' error' : state === 'ok' ? ' ok' : ''
  node.className = 'feedback' + kind
}
let latestProviders = []
let providerUpdates = {}

function extractSemverText(raw) {
  if (!raw) return ''
  const m = String(raw).match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)
  return m ? m[1] : ''
}

function isNewerSemver(current, latest) {
  const cur = extractSemverText(current)
  const lat = extractSemverText(latest)
  if (!cur || !lat) return false
  const parse = v => {
    const [core, pre = ''] = v.split('-', 2)
    return { nums: core.split('.').map(n => parseInt(n, 10) || 0), pre }
  }
  const a = parse(lat)
  const b = parse(cur)
  for (let i = 0; i < 3; i++) {
    if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i]
  }
  if (a.pre === b.pre) return false
  if (!a.pre) return true
  if (!b.pre) return false
  return a.pre.localeCompare(b.pre, undefined, { numeric: true }) > 0
}

function makeDownloadSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.6')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  const p1 = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  p1.setAttribute('d', 'M8 2.5v7.5m0 0L5.2 7.2M8 10l2.8-2.8M3 13h10')
  svg.append(p1)
  return svg
}

function providerRow(provider, previous) {
  const manage = !preview || canManage()
  const canInstall = manage && provider.installable
  const item = document.createElement('details')
  item.className = 'provider'
  item.dataset.provider = provider.id
  item.open = previous.has(provider.id)
  const heading = document.createElement('summary')
  const icon = document.createElement('img')
  icon.width = icon.height = 22
  icon.alt = ''
  icon.src = cliIcons.get(provider.id) || cliIcons.get('default')
  const titleGroup = document.createElement('span')
  titleGroup.className = 'provider-title-group spacer'
  const label = document.createElement('strong')
  label.textContent = provider.title || provider.id
  titleGroup.append(label)
  const curVersion = provider.available ? extractSemverText(provider.version) : ''
  if (curVersion) {
    const ver = document.createElement('span')
    ver.className = 'provider-version'
    ver.textContent = curVersion
    titleGroup.append(ver)
  }
  const latestVersion = providerUpdates[provider.id]?.latestVersion
  const hasUpdate = provider.available && canInstall && isNewerSemver(provider.version, latestVersion)
  if (hasUpdate) {
    const pill = document.createElement('button')
    pill.type = 'button'
    pill.className = 'update-pill'
    pill.dataset.installBtn = provider.id
    pill.disabled = !!providerBusyId
    pill.append(makeDownloadSvg(), document.createTextNode(providerBusyId === provider.id ? '更新中…' : ('更新到 ' + latestVersion)))
    pill.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      void runInstallProvider(provider, true)
    })
    titleGroup.append(pill)
  }
  const summaryRight = document.createElement('span')
  summaryRight.className = 'provider-summary-actions'
  if (provider.managedInstalled) {
    const tag = document.createElement('span')
    tag.className = 'provider-tag'
    tag.textContent = ({ global: '全局安装', 'user-local': '用户目录', managed: '旧版托管' }[provider.installScope] || '已安装')
    summaryRight.append(tag)
  }
  if (provider.providerConfig?.mode === 'provider') {
    const tag = document.createElement('span')
    tag.className = 'provider-tag'
    tag.textContent = 'Provider: ' + (provider.providerConfig.providerName || '自定义')
    summaryRight.append(tag)
  }
  const badge = document.createElement('span')
  const needsLogin = provider.available && provider.authentication === 'required'
  badge.className = needsLogin ? 'status warn' : provider.available ? 'status on' : 'status'
  badge.textContent = needsLogin ? '需登录' : provider.available ? '已检测到' : '暂不可用'
  summaryRight.append(badge)
  if (!provider.available && canInstall) {
    const quickInstall = document.createElement('button')
    quickInstall.type = 'button'
    quickInstall.className = 'sm primary'
    quickInstall.dataset.installBtn = provider.id
    quickInstall.textContent = providerBusyId === provider.id ? '安装中…' : '安装'
    quickInstall.disabled = !!providerBusyId
    quickInstall.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      void runInstallProvider(provider, false)
    })
    summaryRight.append(quickInstall)
  }
  heading.append(icon, titleGroup, summaryRight)
  item.append(heading)
  const line = (value, style = 'muted') => {
    const element = document.createElement('p')
    element.className = style
    element.textContent = value
    item.append(element)
  }
  if (provider.binary) line('路径　' + provider.binary)
  if (provider.version) line('版本　' + provider.version)
  if (provider.source && provider.source !== 'none') {
    const scopeLabel = provider.managedInstalled && provider.binary === provider.managedBinary
      ? ({ global: 'npm 全局安装', 'user-local': 'npm 用户全局（~/.npm-global）', managed: '旧版托管目录' }[provider.installScope] || provider.source)
      : provider.source
    line('来源　' + scopeLabel)
  }
  if (provider.available && provider.authentication) {
    const authText = { 'known-valid': '已检测到认证', required: preview ? '尚未登录' : '尚未登录（请点击下方「CLI 登录」或配置模型 Provider）', unknown: '状态未知（执行时确认）' }[provider.authentication]
    if (authText) line('认证　' + authText, provider.authentication === 'required' ? 'error' : 'muted')
  }
  if (provider.defaultModel || provider.modelCount) {
    const parts = [provider.defaultModel ? ('默认模型：' + provider.defaultModel) : null, provider.modelCount ? ('可用模型 ' + provider.modelCount + ' 个') : null].filter(Boolean)
    line('模型　' + parts.join(' · '))
  }
  if (provider.providerConfig?.mode === 'provider') {
    line('Provider　' + (provider.providerConfig.providerName || '自定义') + (provider.providerConfig.model ? ' · ' + provider.providerConfig.model : ''))
  }
  if (provider.checkedAt) line('检测时间　' + new Date(provider.checkedAt).toLocaleString())
  if (provider.error) line(provider.error, 'error')
  if (!provider.available && canInstall && provider.npmPackage) {
    line('支持界面一键全局安装：npm install -g ' + provider.npmPackage)
  } else if (!provider.available && provider.installHint) {
    line(provider.installHint)
  } else if (!provider.available && !provider.error) {
    line('请确认 CLI 已安装，且 AgentHost 的运行环境能找到它。')
  }
  const caps = provider.capabilities
  if (provider.available && caps) {
    const values = list => list?.length ? list.join('、') : '无'
    line('输入　' + values(caps.inputModes) + '　·　恢复　' + values(caps.resume) + '　·　取消　' + caps.cancellation)
    line('工具　' + values(caps.toolBridges) + '　·　图片　' + values(caps.images) + '　·　子智能体　' + caps.subagents)
  }
  if (provider.available && provider.connection === 'acp' && !caps?.resume.includes('native-session')) line('原生会话恢复待 ACP 握手确认。')
  if (!manage) return item
  const actions = document.createElement('div')
  actions.className = 'actions'
  if (provider.available && provider.configurable && (!preview || management.defaults)) {
    const configButton = document.createElement('button')
    configButton.type = 'button'
    configButton.className = 'sm'
    configButton.textContent = '配置执行默认值'
    configButton.addEventListener('click', () => openAgentConfig(provider))
    actions.append(configButton)
  }
  if (provider.available && provider.authSupported && (!preview || canSendSecrets())) {
    const authBtn = document.createElement('button')
    authBtn.type = 'button'
    authBtn.className = needsLogin ? 'sm primary' : 'sm'
    authBtn.textContent = 'CLI 登录'
    authBtn.addEventListener('click', () => void openAuthTerminalDialog(provider))
    actions.append(authBtn)
  }
  if (provider.providerConfig?.supported && (!preview || canSendSecrets())) {
    const pmBtn = document.createElement('button')
    pmBtn.type = 'button'
    pmBtn.className = 'sm'
    pmBtn.textContent = '模型 Provider'
    pmBtn.addEventListener('click', () => void openProviderModelDialog(provider))
    actions.append(pmBtn)
  }
  if (provider.available && provider.modelTestSupported && (!preview || management.modelTest)) {
    const testBtn = document.createElement('button')
    testBtn.type = 'button'
    testBtn.className = 'sm'
    testBtn.textContent = '模型测试'
    testBtn.addEventListener('click', () => openModelTestDialog(provider))
    actions.append(testBtn)
  }
  if (!provider.available && canInstall) {
    const installBtn = document.createElement('button')
    installBtn.type = 'button'
    installBtn.className = 'sm primary'
    installBtn.dataset.installBtn = provider.id
    installBtn.textContent = providerBusyId === provider.id ? '安装中…' : '一键安装'
    installBtn.disabled = !!providerBusyId
    installBtn.addEventListener('click', () => void runInstallProvider(provider, false))
    actions.append(installBtn)
  }
  if (provider.available && canInstall) {
    if (preview || hasUpdate) {
      const upgradeBtn = document.createElement('button')
      upgradeBtn.type = 'button'
      upgradeBtn.className = 'sm'
      upgradeBtn.dataset.installBtn = provider.id
      upgradeBtn.textContent = providerBusyId === provider.id ? '更新中…' : preview ? '更新到最新版' : ('更新到 ' + latestVersion)
      upgradeBtn.disabled = !!providerBusyId
      upgradeBtn.addEventListener('click', () => void runInstallProvider(provider, true))
      actions.append(upgradeBtn)
    }
    if (provider.managedInstalled && (!preview || management.access === 'full')) {
      const uninstallBtn = document.createElement('button')
      uninstallBtn.type = 'button'
      uninstallBtn.className = 'sm danger'
      uninstallBtn.dataset.uninstallBtn = provider.id
      uninstallBtn.textContent = '卸载'
      uninstallBtn.disabled = !!providerBusyId
      uninstallBtn.addEventListener('click', () => void runUninstallProvider(provider))
      actions.append(uninstallBtn)
    }
  }
  if (actions.childNodes.length) item.append(actions)
  return item
}
let detection = 0
let updateCheckId = 0

function renderProviderLists(providers) {
  latestProviders = providers
  const previous = new Set([...document.querySelectorAll('.provider[open]')].map(item => item.dataset.provider))
  const available = [], missing = []
  for (const provider of providers) (provider.available ? available : missing).push(providerRow(provider, previous))
  $('providers').replaceChildren(...available)
  $('unavailableItems').replaceChildren(...missing)
  $('unavailableProviders').hidden = !missing.length
  $('unavailableCount').textContent = '查看暂不可用的 CLI（' + missing.length + '）'
  $('providerCount').textContent = '已检测到 ' + available.length + ' / ' + providers.length
  if ($('navProviderBadge')) $('navProviderBadge').textContent = String(available.length)
  return available.length
}

${preview ? '' : String.raw`
async function checkProviderUpdates(providers, forceRefresh = false) {
  const ids = providers.filter(p => p.available && p.installable).map(p => p.id)
  if (!ids.length) return
  const reqId = ++updateCheckId
  try {
    const query = '?ids=' + encodeURIComponent(ids.join(',')) + (forceRefresh ? '&refresh=1' : '')
    const { updates } = await request('/api/providers/updates' + query)
    if (reqId !== updateCheckId || !updates) return
    providerUpdates = { ...providerUpdates, ...updates }
    if (latestProviders.length) renderProviderLists(latestProviders)
  } catch { /* non-blocking */ }
}

`}
async function refreshProviders(forceUpdateCheck = false) {
  const id = ++detection
  $('probeProviders').disabled = true
  feedback($('providerMessage'), preview ? '正在读取智能体列表…' : '正在检测本机 CLI…')
  try {
    if (preview && forceUpdateCheck && canManage()) await providerRequest('providers.refresh')
    const { providers, gitStatus } = await request('/api/providers')
    if (id !== detection) return
    if (!preview) renderGitStatusSummary(gitStatus)
    const count = renderProviderLists(providers)
    feedback($('providerMessage'), count ? '' : '当前未检测到可用的 CLI。')
    if (!preview) void checkProviderUpdates(providers, forceUpdateCheck)
  } catch (error) {
    if (id !== detection) return
    $('providers').replaceChildren()
    $('unavailableItems').replaceChildren()
    $('unavailableProviders').hidden = true
    $('providerCount').textContent = ''
    feedback($('providerMessage'), '检测失败，' + error.message, true)
  } finally {
    if (id === detection) $('probeProviders').disabled = false
  }
}
${preview ? '' : String.raw`
function updateModes() {
  $('listenFields').hidden = !$('listenEnabled').checked
  $('serverFields').hidden = !$('serversEnabled').checked
  $('hubFields').hidden = !$('hubEnabled').checked
  const host = $('listenHost').value.trim().replace(/^\[|\]$/g, '')
  const port = $('listenPort').value.trim()
  let hosts = host ? [host] : []
  if (host === '0.0.0.0' || host === '::') {
    hosts = addresses.filter(address => address.includes(':') === (host === '::'))
  }
  const urls = hosts.map(address => 'ws://' + (address.includes(':') ? '[' + address + ']' : address) + ':' + port + '/ws/nodes')
  $('listenExample').textContent = !host || !port ? '' : urls.length ? 'SuperAgent 连接地址：\n' + urls.join('\n')
    : '请在 SuperAgent 中使用这台电脑可访问的 IP 地址和监听端口。'
  renderConnectionStatuses()
  renderOverviewConnections()
  updateGitPolicyView()
}
const gitModeHints = {
  'host-native': '复用当前执行节点本机已登录的 Git Credential Manager / 凭据配置（非交互模式）。适合单团队专用节点。',
  'managed-scoped': '彻底隔离本机全局 Git 配置，凭据由各 SuperAgent Profile 控制面按任务实时代签且不落盘，安全支持单节点并发多 Profile。',
  'unavailable': '拒绝所有带仓库的工作区任务，仅允许无仓库任务。',
}
const gitModeBadges = {
  'host-native': { cls: 'status on', text: '本机原生' },
  'managed-scoped': { cls: 'status live', text: '控制面隔离代签' },
  'unavailable': { cls: 'status warn', text: '已禁止仓库' },
}
function updateGitPolicyView() {
  const mode = $('gitPolicyMode')?.value || 'host-native'
  const hint = $('gitPolicyModeHint')
  if (hint) hint.textContent = gitModeHints[mode] || ''
  const badge = $('gitPolicyBadge')
  const info = gitModeBadges[mode] || gitModeBadges['host-native']
  if (badge) { badge.className = info.cls; badge.textContent = info.text }
}
function renderGitStatusSummary(gitStatus) {
  const node = $('gitStatusSummary')
  if (!node || !gitStatus) return
  const gitText = gitStatus.git?.available ? ('Git ' + (gitStatus.git.version || '可用')) : '未检测到 Git'
  const lfsText = gitStatus.lfs?.available ? ('Git LFS ' + (gitStatus.lfs.version || '可用')) : '未检测到 Git LFS'
  node.textContent = '本机环境：' + gitText + ' · ' + lfsText + ' · 当前生效策略：' + gitStatus.mode + '。修改 Git 策略后需重启执行器生效。'
}
function normalizeUrlKey(raw, isHub = false) {
  try {
    const url = new URL(String(raw || '').trim())
    if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) return undefined
    return isHub ? new URL('/ws/execution-hub/node', url).href : url.href
  } catch { return undefined }
}
function linkPresentation(item) {
  if (!item) return { cls: 'status', text: '未运行', detail: '', isError: false }
  if (item.state === 'connected') {
    const at = item.connectedAt ? '连接于 ' + new Date(item.connectedAt).toLocaleTimeString() : ''
    return { cls: 'status live', text: '已连接', detail: at, isError: false }
  }
  if (item.state === 'connecting') return { cls: 'status warn', text: '连接中…', detail: '', isError: false }
  if (item.state === 'reconnecting') return { cls: 'status warn', text: '重连中', detail: item.error || '', isError: !!item.error }
  return { cls: 'status err', text: '连接失败', detail: item.error || '', isError: true }
}
function summarizeServersStatus(conn, enabled, activeConfiguredCount) {
  if (!enabled) {
    return conn?.servers?.length ? { cls: 'status warn', text: '待保存停用', show: true } : { cls: 'status', text: '未开启', show: false }
  }
  if (!conn) return { cls: 'status', text: '未运行', show: true }
  const runtimeServers = conn.servers || []
  if (!runtimeServers.length) {
    return activeConfiguredCount > 0 ? { cls: 'status warn', text: '待保存生效', show: true } : { cls: 'status', text: '已全部停用', show: true }
  }
  const connected = runtimeServers.filter(s => s.state === 'connected').length
  const total = runtimeServers.length
  if (connected === total) {
    return { cls: 'status live', text: total === 1 ? '已连接' : '已连接 ' + connected + '/' + total, show: true }
  }
  if (connected > 0) return { cls: 'status warn', text: '已连接 ' + connected + '/' + total, show: true }
  if (runtimeServers.some(s => s.state === 'error')) return { cls: 'status err', text: '连接失败', show: true }
  if (runtimeServers.some(s => s.state === 'reconnecting')) return { cls: 'status warn', text: '重连中', show: true }
  return { cls: 'status warn', text: '连接中…', show: true }
}
function summarizeListenStatus(conn, enabled) {
  if (!enabled) {
    return conn?.listen ? { cls: 'status warn', text: '待保存停用', show: true } : { cls: 'status', text: '未开启', show: false }
  }
  if (!conn) return { cls: 'status', text: '未运行', show: true }
  if (!conn.listen) return { cls: 'status warn', text: '待保存生效', show: true }
  if (conn.listen.state === 'connected') return { cls: 'status live', text: '已接入 SuperAgent', show: true }
  return { cls: 'status on', text: '监听中', show: true }
}
function summarizeHubStatus(conn, enabled, currentUrl) {
  if (!enabled) {
    return conn?.hub ? { cls: 'status warn', text: '待保存停用', detail: '', isError: false, show: true }
      : { cls: 'status', text: '未开启', detail: '', isError: false, show: false }
  }
  if (!conn) return { cls: 'status', text: '未运行', detail: '', isError: false, show: true }
  if (!conn.hub) return { cls: 'status warn', text: '待保存生效', detail: '', isError: false, show: true }
  const currentKey = normalizeUrlKey(currentUrl, true)
  const runtimeKey = normalizeUrlKey(conn.hub.url, true)
  if (currentKey && runtimeKey && currentKey !== runtimeKey) {
    return { cls: 'status warn', text: '待保存生效', detail: 'Hub 地址已修改，保存配置即可热生效', isError: false, show: true }
  }
  return { ...linkPresentation(conn.hub), show: true }
}
function channelLiveAction(channel, conn) {
  if (!conn) return null
  if (channel === 'listen') {
    if (conn.listen) return { action: 'stop', text: '停止监听', danger: true }
    if (config?.listen?.host && config?.listen?.port && config?.listen?.token) return { action: 'start', text: '启动监听', danger: false }
    return null
  }
  if (channel === 'servers') {
    if (conn.servers?.length) return { action: 'stop', text: '全部断开', danger: true }
    if (config?.servers?.some(s => s.url && s.enabled !== false)) return { action: 'start', text: '启动连接', danger: false }
    return null
  }
  if (channel === 'hub') {
    if (conn.hub) return { action: 'stop', text: '断开 Hub', danger: true }
    if (config?.hub?.endpointUrl && config?.hub?.token) return { action: 'start', text: '连接 Hub', danger: false }
    return null
  }
  return null
}
let channelBusy = false
async function invokeChannelAction(payload, targetNode) {
  if (channelBusy || actionPending || closed) return
  channelBusy = true
  renderConnectionStatuses()
  renderOverviewConnections()
  try {
    const result = await request('/api/connections/channel', 'POST', payload)
    if (result.config) loadConfig(result.config)
    await refreshStatus()
    feedback(targetNode, result.message || '操作已完成')
  } catch (e) {
    feedback(targetNode, e.message, true)
  } finally {
    channelBusy = false
    renderConnectionStatuses()
    renderOverviewConnections()
  }
}
function renderConnectionStatuses() {
  const conn = lastStatus?.connections
  const listenBadge = $('listenStatus')
  if (listenBadge) {
    const info = summarizeListenStatus(conn, $('listenEnabled').checked)
    listenBadge.className = info.cls
    listenBadge.textContent = info.text
    listenBadge.hidden = !info.show
  }
  const activeConfiguredCount = collectServers().filter(s => s.url && s.enabled !== false).length
  const serversBadge = $('serversStatus')
  if (serversBadge) {
    const info = summarizeServersStatus(conn, $('serversEnabled').checked, activeConfiguredCount)
    serversBadge.className = info.cls
    serversBadge.textContent = info.text
    serversBadge.hidden = !info.show
  }
  const hubBadge = $('hubStatus')
  const hubDetail = $('hubStatusDetail')
  if (hubBadge) {
    const info = summarizeHubStatus(conn, $('hubEnabled').checked, $('hubUrl').value)
    hubBadge.className = info.cls
    hubBadge.textContent = info.text
    hubBadge.hidden = !info.show
    if (hubDetail) {
      hubDetail.textContent = info.detail || ''
      hubDetail.className = 'mode-status-detail ' + (info.isError ? 'error' : 'muted')
      hubDetail.hidden = !info.show || !info.detail
    }
  }
  for (const btn of document.querySelectorAll('[data-channel-btn]')) {
    const channel = btn.dataset.channelBtn
    const spec = channelLiveAction(channel, conn)
    if (!spec) {
      btn.hidden = true
      continue
    }
    btn.hidden = false
    btn.textContent = spec.text
    btn.className = 'sm mode-ctrl' + (spec.danger ? ' danger' : '')
    btn.dataset.channelAction = spec.action
    btn.disabled = channelBusy || actionPending || closed
  }
  const runtimeByUrl = new Map()
  for (const item of conn?.servers || []) {
    const key = normalizeUrlKey(item.url) || item.url
    if (!runtimeByUrl.has(key)) runtimeByUrl.set(key, item)
  }
  const savedByUrl = new Map()
  for (const item of config?.servers || []) {
    const key = normalizeUrlKey(item.url) || item.url
    if (key && !savedByUrl.has(key)) savedByUrl.set(key, item)
  }
  for (const row of $('servers').querySelectorAll('.server')) {
    const statusBar = row.querySelector('.server-status')
    if (!statusBar) continue
    const url = row.querySelector('.url').value.trim()
    const enabledInput = row.querySelector('.server-enabled')
    const rowEnabled = enabledInput ? enabledInput.checked : true
    row.classList.toggle('is-disabled', !rowEnabled)
    if (!url) { statusBar.hidden = true; continue }
    statusBar.hidden = false
    const badge = row.querySelector('.server-status-badge')
    const detail = row.querySelector('.server-status-detail')
    const liveActions = row.querySelector('.server-live-actions')
    const connectBtn = row.querySelector('.server-connect')
    const reconnectBtn = row.querySelector('.server-reconnect')
    const disconnectBtn = row.querySelector('.server-disconnect')
    const key = normalizeUrlKey(url) || url
    const match = runtimeByUrl.get(key)
    const isSaved = savedByUrl.has(key)
    if (liveActions) {
      const showLive = !!conn && isSaved
      liveActions.hidden = !showLive
      if (showLive) {
        connectBtn.hidden = !!match
        reconnectBtn.hidden = !match
        disconnectBtn.hidden = !match
        connectBtn.disabled = reconnectBtn.disabled = disconnectBtn.disabled = channelBusy || actionPending || closed
      }
    }
    if (!rowEnabled) {
      if (match) {
        badge.className = 'server-status-badge status warn'
        badge.textContent = '待保存停用'
        detail.textContent = '保存配置即可断开此连接'
        detail.className = 'server-status-detail muted'
      } else {
        badge.className = 'server-status-badge status'
        badge.textContent = '已停用'
        detail.textContent = '已保留地址与 Token'
        detail.className = 'server-status-detail muted'
      }
      continue
    }
    if (!conn) {
      badge.className = 'server-status-badge status'
      badge.textContent = '未运行'
      detail.textContent = ''
      detail.className = 'server-status-detail muted'
      continue
    }
    if (!match) {
      badge.className = 'server-status-badge status warn'
      badge.textContent = '待保存生效'
      detail.textContent = '保存配置即可热生效，不影响其他通道'
      detail.className = 'server-status-detail muted'
      continue
    }
    const info = linkPresentation(match)
    badge.className = 'server-status-badge ' + info.cls
    badge.textContent = info.text
    detail.textContent = info.detail
    detail.className = 'server-status-detail ' + (info.isError ? 'error' : 'muted')
  }
}
function renderOverviewConnections() {
  const container = $('overviewConnections')
  if (!container) return
  const nodeId = $('nodeId')?.value.trim() || '自动生成'
  const stateDir = $('stateDir')?.value.trim() || '~/.superagent-studio/agent-host'
  if ($('overviewNodeId')) $('overviewNodeId').textContent = nodeId
  if ($('overviewStateDir')) $('overviewStateDir').textContent = stateDir
  if ($('sidebarPath')) $('sidebarPath').textContent = stateDir
  if ($('topbarNode')) {
    $('topbarNode').textContent = nodeId
    $('topbarNode').hidden = nodeId === '自动生成'
  }
  const conn = lastStatus?.connections
  const configuredServers = collectServers().filter(s => s.url)
  const activeServers = configuredServers.filter(s => s.enabled !== false)
  const serverNames = configuredServers.map(s => s.name).filter(Boolean)
  const serverDetail = configuredServers.length
    ? (serverNames.length
        ? '已配置 ' + configuredServers.length + ' 个（启用 ' + activeServers.length + ' 个）：' + serverNames.join('、')
        : '已配置 ' + configuredServers.length + ' 个 SuperAgent 地址（启用 ' + activeServers.length + ' 个）')
    : '已开启，请添加目标地址'
  const listenBadge = conn
    ? summarizeListenStatus(conn, $('listenEnabled').checked)
    : { cls: $('listenEnabled').checked ? 'status on' : 'status', text: $('listenEnabled').checked ? '已开启' : '未开启' }
  const serversBadge = conn
    ? summarizeServersStatus(conn, $('serversEnabled').checked, activeServers.length)
    : { cls: $('serversEnabled').checked ? 'status on' : 'status', text: $('serversEnabled').checked ? '已开启' : '未开启' }
  const hubBadge = conn
    ? summarizeHubStatus(conn, $('hubEnabled').checked, $('hubUrl').value)
    : { cls: $('hubEnabled').checked ? 'status on' : 'status', text: $('hubEnabled').checked ? '已开启' : '未开启' }
  const items = [
    {
      tab: 'listen', title: '服务端监听',
      badge: listenBadge,
      live: channelLiveAction('listen', conn),
      detail: $('listenEnabled').checked
        ? ($('listenHost').value.trim() || '127.0.0.1') + ':' + ($('listenPort').value.trim() || '19840')
        : '未开启本机监听端口',
    },
    {
      tab: 'servers', title: '客户端直连',
      badge: serversBadge,
      live: channelLiveAction('servers', conn),
      detail: $('serversEnabled').checked ? serverDetail : '未开启主动外连',
    },
    {
      tab: 'hub', title: 'Studio Hub',
      badge: hubBadge,
      live: channelLiveAction('hub', conn),
      detail: $('hubEnabled').checked
        ? ($('hubUrl').value.trim() || '已开启，请填写 Hub 地址')
        : '未接入 Studio Hub',
    },
  ]
  container.replaceChildren(...items.map(item => {
    const card = document.createElement('div')
    card.className = 'overview-card'
    const head = document.createElement('div')
    head.className = 'overview-card-head'
    const name = document.createElement('span')
    name.className = 'overview-card-title'
    name.textContent = item.title
    const badge = document.createElement('span')
    badge.className = item.badge.cls
    badge.textContent = item.badge.text
    head.append(name, badge)
    const detail = document.createElement('div')
    detail.className = 'overview-card-detail mono'
    detail.textContent = item.detail
    const actions = document.createElement('div')
    actions.className = 'overview-card-actions'
    if (item.live) {
      const toggleBtn = document.createElement('button')
      toggleBtn.type = 'button'
      toggleBtn.className = item.live.danger ? 'danger' : ''
      toggleBtn.textContent = item.live.text
      toggleBtn.disabled = channelBusy || actionPending || closed
      toggleBtn.addEventListener('click', () => invokeChannelAction({ channel: item.tab, action: item.live.action }, $('message')))
      actions.append(toggleBtn)
    }
    const action = document.createElement('button')
    action.type = 'button'
    action.textContent = '定位配置'
    action.addEventListener('click', () => {
      showPanel('control')
      showConnTab(item.tab)
      document.querySelector('[data-mode-tab="' + item.tab + '"]')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
    })
    actions.append(action)
    card.append(head, detail, actions)
    return card
  }))
}
function destination(address) {
  return normalizeUrlKey(address.value, address.id === 'hubUrl')
}
function bindToken(address, token, saved) {
  token.value = saved || ''
  const key = () => destination(address) || 'draft:' + address.value.trim()
  let bound = token.value ? key() : undefined
  let previous = key()
  const check = () => {
    if (previous !== key()) {
      previous = key()
      const hub = address.id === 'hubUrl'
      const grants = hub ? [$('hubManagementAccess'), $('projectManagementAccess')] : [address.closest('.server').querySelector('.management-access')]
      for (const grant of grants) {
        if (grant.value !== 'none') grant.value = 'read'
        syncSelectUi(grant)
      }
      if (hub) {
        $('hubAgentConfigAccess').value = ''
        syncSelectUi($('hubAgentConfigAccess'))
      }
    }
    if (bound && bound !== key()) {
      token.value = ''
      token.placeholder = '地址已变更，请重新填写'
      bound = undefined
    }
  }
  address.oninput = check
  address.onchange = () => {
    check()
    if (!bound && token.value) bound = destination(address)
  }
  token.oninput = () => { bound = token.value ? destination(address) : undefined }
}
function addServer(server = {}) {
  const row = $('serverTemplate').content.firstElementChild.cloneNode(true)
  const nameInput = row.querySelector('.name')
  nameInput.value = server.name || ''
  nameInput.addEventListener('input', renderOverviewConnections)
  const urlInput = row.querySelector('.url')
  urlInput.value = server.url || ''
  const access = row.querySelector('.management-access')
  access.value = server.managementAccess || 'read'
  enhanceSelect(access)
  bindToken(urlInput, row.querySelector('.token'), server.token)
  const enabledInput = row.querySelector('.server-enabled')
  if (enabledInput) enabledInput.checked = server.enabled !== false
  const syncServerUi = () => { renderConnectionStatuses(); renderOverviewConnections() }
  urlInput.addEventListener('input', syncServerUi)
  enabledInput?.addEventListener('change', syncServerUi)
  row.querySelector('.server-remove').addEventListener('click', () => { row.remove(); syncServerUi() })
  row.querySelector('.server-connect')?.addEventListener('click', () =>
    invokeChannelAction({ channel: 'server', url: urlInput.value.trim(), action: 'connect' }, $('saveMessage')))
  row.querySelector('.server-reconnect')?.addEventListener('click', () =>
    invokeChannelAction({ channel: 'server', url: urlInput.value.trim(), action: 'reconnect' }, $('saveMessage')))
  row.querySelector('.server-disconnect')?.addEventListener('click', () =>
    invokeChannelAction({ channel: 'server', url: urlInput.value.trim(), action: 'disconnect' }, $('saveMessage')))
  $('servers').append(row)
  renderConnectionStatuses()
}
function collectServers() {
  return [...$('servers').querySelectorAll('.server')].map(row => {
    const name = row.querySelector('.name').value.trim()
    const url = row.querySelector('.url').value.trim()
    const token = row.querySelector('.token').value.trim()
    const enabledInput = row.querySelector('.server-enabled')
    const enabled = enabledInput ? enabledInput.checked : true
    const managementAccess = row.querySelector('.management-access').value
    return { ...(name ? { name } : {}), url, token, managementAccess, ...(enabled ? {} : { enabled: false }) }
  }).filter(server => server.name || server.url || server.token)
}
function loadConfig(c) {
  config = c
  $('stateDir').value = c.stateDir || ''
  $('nodeId').value = c.nodeId || ''
  $('maxConcurrentAttempts').value = c.maxConcurrentAttempts ?? ''
  $('listenEnabled').checked = !!c.listen && c.listen.enabled !== false
  $('serversEnabled').checked = c.serversEnabled ?? !!c.servers?.length
  $('hubEnabled').checked = !!c.hub && c.hub.enabled !== false
  $('listenHost').value = c.listen?.host || '127.0.0.1'
  $('listenPort').value = c.listen?.port || '19840'
  $('listenToken').value = c.listen?.token || ''
  $('listenManagementAccess').value = c.listen?.managementAccess || 'read'
  $('hubUrl').value = c.hub?.endpointUrl || ''
  $('hubManagementAccess').value = c.hub?.managementAccess || 'read'
  $('projectManagementAccess').value = c.hub?.projectManagementAccess || 'read'
  $('hubAgentConfigAccess').value = c.hub?.agentConfigAccess || ''
  $('hubModelTestEnabled').checked = c.hub?.agentModelTestEnabled !== false
  bindToken($('hubUrl'), $('hubToken'), c.hub?.token)
  $('gitPolicyMode').value = c.gitPolicy?.mode || 'host-native'
  $('gitPolicyLfs').value = c.gitPolicy?.lfs || 'optional'
  $('gitAllowedRefPrefix').value = c.gitPolicy?.allowedRefPrefix || 'refs/heads/ticket/'
  $('gitAllowedOrigins').value = (c.gitPolicy?.allowedOrigins || []).join('\n')
  $('servers').replaceChildren()
  for (const server of c.servers || []) addServer(server)
  if (!c.servers?.length) addServer()
  updateModes()
  syncAllSelects()
  $('save').disabled = false
}
async function load() {
  try {
    const [saved, local] = await Promise.all([request('/api/config'), request('/api/addresses').catch(() => [])])
    addresses = local
    loadConfig(saved)
    await refreshStatus()
  } catch (e) { feedback($('message'), e.message, true) }
}
let lastStatus = null
let actionPending = false
const actionIdleText = { start: '启动', restart: '重启', 'stop-execution': '停止执行器', stop: '退出进程' }
const actionBusyText = { start: '启动中…', restart: '重启中…', 'stop-execution': '停止执行器中…', stop: '退出中…' }
function syncControlButtons(s, busyAction) {
  const buttons = document.querySelectorAll('[data-action]')
  const execution = s?.state === 'running' ? s.execution : undefined
  const isRunning = !!s?.running && (!execution || execution === 'running')
  const isTransitional = s?.state === 'starting' || s?.state === 'stopping' || execution === 'starting'
  const allowStart = !closed && !actionPending && !!s && !isTransitional && !isRunning
  const allowRestart = !closed && !actionPending && !!s && !isTransitional && isRunning
  const allowStopExecution = !closed && !actionPending && !!s && !isTransitional && isRunning
  const allowStop = !closed && !actionPending && !!s?.running && !isTransitional
  for (const button of buttons) {
    const action = button.dataset.action
    if (busyAction === action) button.textContent = actionBusyText[action] || button.textContent
    else if (!actionPending && actionIdleText[action]) button.textContent = actionIdleText[action]
    if (action === 'start') button.disabled = !allowStart
    else if (action === 'restart') button.disabled = !allowRestart
    else if (action === 'stop-execution') button.disabled = !allowStopExecution
    else if (action === 'stop') button.disabled = !allowStop
  }
}
async function refreshStatus() {
  if (closed) return
  try {
    const s = await request('/api/status')
    if (closed) return
    lastStatus = s
    const execution = s.state === 'running' ? s.execution : undefined
    const status = ({ 'needs-config': '待配置', starting: '启动中', running: '运行中', failed: '执行器启动失败', stopped: '执行器已停止' })[execution]
      || ({ starting: '启动中', running: '运行中', stopping: '停止中', stopped: '已停止' })[s.state]
    $('status').textContent = status || '状态未知'
    $('status').className = 'status ' + (s.running && (!execution || execution === 'running') ? 'on' : '')
    $('pid').textContent = s.pid ? 'PID ' + s.pid : ''
    $('executionError').textContent = s.executionError || ''
    $('executionError').hidden = !s.executionError
    syncControlButtons(s)
    renderConnectionStatuses()
    renderOverviewConnections()
  } catch (e) {
    if (closed) return
    lastStatus = null
    $('status').textContent = '状态未知'
    $('status').className = 'status'
    $('pid').textContent = ''
    syncControlButtons(null)
    renderConnectionStatuses()
    renderOverviewConnections()
    feedback($('message'), e.message, true)
  }
}
async function save() {
  if (!config) return
  $('save').disabled = true
  feedback($('saveMessage'), '')
  try {
    // Recheck at submission in case an autofill did not emit an input event.
    for (const address of document.querySelectorAll('#hubUrl, #servers .url')) address.dispatchEvent(new Event('change'))
    const next = {
      ...config, stateDir: $('stateDir').value.trim(), nodeId: $('nodeId').value,
      servers: collectServers(), serversEnabled: $('serversEnabled').checked,
    }
    const limit = $('maxConcurrentAttempts').value
    if (limit) next.maxConcurrentAttempts = Number(limit)
    else delete next.maxConcurrentAttempts
    if (config.listen || $('listenEnabled').checked || $('listenToken').value.trim()) {
      next.listen = {
        ...config.listen, enabled: $('listenEnabled').checked, host: $('listenHost').value.trim(),
        port: Number($('listenPort').value), token: $('listenToken').value.trim(),
        managementAccess: $('listenManagementAccess').value,
      }
    }
    if (config.hub || $('hubEnabled').checked || $('hubUrl').value.trim() || $('hubToken').value.trim()) {
      next.hub = {
        ...config.hub, enabled: $('hubEnabled').checked,
        endpointUrl: $('hubUrl').value.trim(), token: $('hubToken').value.trim(),
        managementAccess: $('hubManagementAccess').value,
        projectManagementAccess: $('projectManagementAccess').value,
        agentConfigAccess: $('hubAgentConfigAccess').value || undefined,
        agentModelTestEnabled: $('hubModelTestEnabled').checked,
      }
    }
    const gitMode = $('gitPolicyMode').value || 'host-native'
    const gitLfs = $('gitPolicyLfs').value || 'optional'
    const gitRefPrefix = $('gitAllowedRefPrefix').value.trim() || 'refs/heads/ticket/'
    const gitOrigins = $('gitAllowedOrigins').value.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const isDefaultGit = gitMode === 'host-native' && gitLfs === 'optional' && gitRefPrefix === 'refs/heads/ticket/' && !gitOrigins.length
    if (config.gitPolicy || !isDefaultGit) {
      next.gitPolicy = {
        mode: gitMode,
        lfs: gitLfs,
        allowedRefPrefix: gitRefPrefix,
        ...(gitOrigins.length ? { allowedOrigins: gitOrigins } : {}),
      }
    } else {
      delete next.gitPolicy
    }
    const result = await request('/api/config', 'PUT', next)
    if (result.config.stateDir !== config.stateDir || JSON.stringify(result.config.gitPolicy ?? null) !== JSON.stringify(config.gitPolicy ?? null)) {
      void refreshProviders()
    }
    loadConfig(result.config)
    if (lastStatus?.connections) {
      try {
        const applied = await request('/api/connections/apply', 'POST')
        await refreshStatus()
        feedback($('saveMessage'), applied.applied
          ? '配置已保存并热生效（仅更新变更通道）'
          : ('配置已保存，' + (applied.message || '请重启执行器使其生效')))
      } catch (applyError) {
        feedback($('saveMessage'), '配置已保存，但热生效失败：' + applyError.message, true)
      }
    } else {
      feedback($('saveMessage'), '配置已保存，请启动或重启 AgentHost 使配置生效')
    }
  } catch (e) { feedback($('saveMessage'), e.message, true) }
  finally { $('save').disabled = false }
}
let statusTimer
async function control(action) {
  if (actionPending || closed) return
  actionPending = true
  syncControlButtons(lastStatus, action)
  feedback($('message'), (actionBusyText[action] || '处理中…'))
  try {
    const result = await request('/api/' + action, 'POST')
    const time = new Date().toLocaleTimeString()
    feedback($('message'), (result.message || '操作完成') + '（' + time + '）')
    if (action === 'stop') {
      closed = true
      lastStatus = null
      clearInterval(statusTimer)
      $('status').textContent = '已停止'
      $('status').className = 'status'
      $('pid').textContent = ''
      $('executionError').hidden = true
      renderConnectionStatuses()
      renderOverviewConnections()
      for (const button of document.querySelectorAll('[data-action], #save, #probeProviders, #addServer')) button.disabled = true
    } else await refreshStatus()
  } catch (e) {
    feedback($('message'), e.message, true)
    await refreshStatus()
  } finally {
    actionPending = false
    if (!closed) syncControlButtons(lastStatus)
  }
}
for (const button of document.querySelectorAll('[data-action]')) {
  button.addEventListener('click', () => control(button.dataset.action))
}
for (const button of document.querySelectorAll('[data-channel-btn]')) {
  button.addEventListener('click', () => {
    const channel = button.dataset.channelBtn
    const action = button.dataset.channelAction
    if (channel && action) void invokeChannelAction({ channel, action }, $('saveMessage'))
  })
}
for (const id of ['listenEnabled', 'serversEnabled', 'hubEnabled', 'gitPolicyMode']) $(id).addEventListener('change', updateModes)
for (const id of ['stateDir', 'nodeId', 'listenHost', 'listenPort', 'hubUrl']) $(id).addEventListener('input', updateModes)
$('addServer').addEventListener('click', () => addServer())
$('save').addEventListener('click', save)
$('probeProviders').addEventListener('click', () => void refreshProviders(true))
`}
${customSelectScript}
${agentConfigScript}
${providerActionsScript}
let workspaceSnapshot = []
let workspaceFilter = 'all'
let workspaceRequest = 0
function workspaceActive(item) { return ['starting', 'running', 'stopping'].includes(item.state) }
function workspaceNeedsReview(item) {
  return item.ownership !== 'ledger' || ['unknown', 'missing'].includes(item.state) || item.ownedWork === 'unknown'
}
function workspaceStatus(item) {
  if (item.ownership !== 'ledger') return ['归属待核验', 'warning']
  if (item.state === 'missing') return ['运行记录存在，但目录缺失', 'warning']
  if (item.ownedWork === 'unknown' || item.state === 'unknown') return ['运行状态待核验', 'warning']
  if (item.state === 'starting') return ['启动中', 'active']
  if (item.state === 'running') return ['执行中', 'active']
  if (item.state === 'stopping') return ['停止中', 'active']
  if (item.state === 'idle') return ['等待后续输入', '']
  return ['执行器已结束', '']
}
function workspaceIcon() {
  const node = document.createElement('span')
  node.className = 'workspace-icon'
  node.setAttribute('aria-hidden', 'true')
  node.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5h6l2 2h9v8.7a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8z"/><path d="M3.5 7.5V5.8A1.8 1.8 0 0 1 5.3 4h4.2l2 2"/></svg>'
  return node
}
function workspaceFact(label, value) {
  const item = document.createElement('div')
  item.className = 'workspace-fact'
  const title = document.createElement('div')
  title.className = 'workspace-fact-label'
  title.textContent = label
  const content = document.createElement('div')
  content.className = 'workspace-fact-value'
  content.textContent = value || '—'
  item.append(title, content)
  return item
}
function workspaceCard(item) {
  const card = document.createElement('details')
  card.className = 'workspace-card'
  const summary = document.createElement('summary')
  const main = document.createElement('div')
  const title = document.createElement('div')
  title.className = 'workspace-title'
  const titleText = document.createElement('span')
  titleText.className = 'workspace-title-text'
  titleText.textContent = item.repository?.name || item.ticketId || '未关联工单的工作目录'
  const state = document.createElement('span')
  const [stateText, stateClass] = workspaceStatus(item)
  state.className = 'workspace-state' + (stateClass ? ' ' + stateClass : '')
  state.textContent = stateText
  title.append(titleText)
  const subtitle = document.createElement('div')
  subtitle.className = 'workspace-subtitle mono'
  subtitle.textContent = item.ticketId ? '工单 ' + item.ticketId + (item.profileId ? ' · Profile ' + item.profileId : '') : item.directory
  main.append(title, subtitle)
  const chevron = document.createElement('span')
  chevron.className = 'workspace-chevron'
  chevron.textContent = '›'
  summary.append(workspaceIcon(), main, state, chevron)
  card.append(summary)

  const body = document.createElement('div')
  body.className = 'workspace-details'
  const facts = document.createElement('div')
  facts.className = 'workspace-facts'
  const git = item.git?.kind === 'dirty'
    ? item.git.changed + ' 项改动' + (item.git.staged ? ' · ' + item.git.staged + ' 项已暂存' : '') + (item.git.untracked ? ' · ' + item.git.untracked + ' 个未跟踪' : '')
    : item.git?.kind === 'clean' ? '干净' : item.git?.kind === 'not-git' ? '不是 Git 工作区' : '不可用'
  const factsToShow = [
    ['智能体', [item.providerId, item.runtimeId].filter(Boolean).join(' · ') || '—'], ['分支', item.branch || '—'], ['Git 状态', git],
    ['Assignment', item.assignmentId || '—'], ['Attempt', item.attemptId ? '#' + item.attemptNumber + ' · ' + item.attemptId : '—'],
    ['控制器', item.controllerId || '—'], ['创建时间', item.createdAt ? new Date(item.createdAt).toLocaleString() : '—'],
    ['最近活动', item.lastActivityAt ? new Date(item.lastActivityAt).toLocaleString() : '—'],
    ['目录状态', item.exists ? '存在' : '不存在'],
  ]
  for (const [label, value] of factsToShow) facts.append(workspaceFact(label, value))
  body.append(facts)
  const pathRow = document.createElement('div')
  pathRow.className = 'workspace-path-row'
  const path = document.createElement('code')
  path.className = 'workspace-path mono'
  path.textContent = item.directory
  const copy = document.createElement('button')
  copy.type = 'button'
  copy.className = 'sm'
  copy.textContent = '复制路径'
  copy.addEventListener('click', async event => {
    event.preventDefault()
    event.stopPropagation()
    try {
      await navigator.clipboard.writeText(item.directory)
      feedback($('workspaceMessage'), '已复制工作区路径')
    } catch { feedback($('workspaceMessage'), '无法访问剪贴板，请手动复制路径', true) }
  })
  pathRow.append(path, copy)
  const remoteRemoval = preview && management.access === 'full' && item.ownership === 'ledger'
    && item.state === 'terminal' && item.ownedWork === 'confirmed-stopped'
    && ['clean', 'not-git'].includes(item.git?.kind)
  if (item.exists && !workspaceActive(item) && (!preview || remoteRemoval)) {
    const removeBtn = document.createElement('button')
    removeBtn.type = 'button'
    removeBtn.className = 'sm danger'
    removeBtn.textContent = '清理'
    removeBtn.addEventListener('click', async event => {
      event.preventDefault()
      event.stopPropagation()
      const needsConfirm = item.git?.kind === 'dirty' || item.ownership !== 'ledger'
      if (preview && !confirm('确认清理远程节点上已结束的工作区？此操作会删除其目录。\n' + item.directory)) return
      if (needsConfirm && !confirm('该工作区存在未提交改动或归属未核验，确认强制清理目录？\\n' + item.directory)) return
      removeBtn.disabled = true
      try {
        ${preview ? "await providerRequest('workspace.remove', undefined, { id: item.id })" : "await request('/api/workspaces/remove', 'POST', { directory: item.directory, force: needsConfirm })"}
        await refreshWorkspaces()
        feedback($('workspaceMessage'), '已清理工作区：' + item.directory)
      } catch (error) {
        feedback($('workspaceMessage'), '清理失败：' + error.message, true)
      } finally {
        removeBtn.disabled = false
      }
    })
    pathRow.append(removeBtn)
  }
  body.append(pathRow)
  card.append(body)
  return card
}
function renderWorkspaces() {
  const query = $('workspaceSearch').value.trim().toLocaleLowerCase()
  const visible = workspaceSnapshot.filter(item => {
    if (workspaceFilter === 'active' && !workspaceActive(item)) return false
    if (workspaceFilter === 'dirty' && item.git?.kind !== 'dirty') return false
    if (workspaceFilter === 'review' && !workspaceNeedsReview(item)) return false
    if (!query) return true
    return [item.ticketId, item.assignmentId, item.profileId, item.controllerId, item.providerId,
      item.repository?.name, item.branch, item.directory].filter(Boolean).join(' ').toLocaleLowerCase().includes(query)
  })
  const activeCount = workspaceSnapshot.filter(workspaceActive).length
  const dirtyCount = workspaceSnapshot.filter(item => item.git?.kind === 'dirty').length
  const reviewCount = workspaceSnapshot.filter(workspaceNeedsReview).length
  $('workspaceCount').textContent = workspaceSnapshot.length + ' 个 · ' + activeCount + ' 执行中 · ' + dirtyCount + ' 有改动 · ' + reviewCount + ' 需核验'
  $('navWorkspaceBadge').textContent = String(workspaceSnapshot.length)
  if (!visible.length) {
    const empty = document.createElement('div')
    empty.className = 'workspace-empty'
    empty.textContent = workspaceSnapshot.length ? '没有符合筛选条件的工作区。' : preview ? '当前连接下暂无可查看的工作区。' : '当前 state 文件夹下没有发现工作区目录。'
    $('workspaceCards').replaceChildren(empty)
  } else $('workspaceCards').replaceChildren(...visible.map(workspaceCard))
}
async function refreshWorkspaces() {
  const requestId = ++workspaceRequest
  $('refreshWorkspaces').disabled = true
  feedback($('workspaceMessage'), preview ? '正在读取远程工作区…' : '正在读取本机工作区…')
  try {
    const result = await request('/api/workspaces')
    if (requestId !== workspaceRequest) return
    workspaceSnapshot = result.workspaces || []
    const messages = []
    if (!result.ledgerAvailable) messages.push(preview ? '节点执行账本暂不可用。' : '没有可识别的本机执行账本；未关联账本的目录会标记为“归属待核验”。')
    if (result.truncated) messages.push('工作区较多，当前只显示最近的 200 个。')
    feedback($('workspaceMessage'), messages.join(' '))
    renderWorkspaces()
  } catch (error) {
    if (requestId !== workspaceRequest) return
    workspaceSnapshot = []
    renderWorkspaces()
    feedback($('workspaceMessage'), '读取工作区失败：' + error.message, true)
  } finally { if (requestId === workspaceRequest) $('refreshWorkspaces').disabled = false }
}
for (const button of document.querySelectorAll('[data-workspace-filter]')) {
  button.addEventListener('click', () => {
    workspaceFilter = button.dataset.workspaceFilter
    for (const item of document.querySelectorAll('[data-workspace-filter]')) item.setAttribute('aria-selected', String(item === button))
    renderWorkspaces()
  })
}
$('workspaceSearch').addEventListener('input', renderWorkspaces)
$('refreshWorkspaces').addEventListener('click', refreshWorkspaces)
${preview ? '' : String.raw`
$('pruneWorkspaces')?.addEventListener('click', async () => {
  const btn = $('pruneWorkspaces')
  btn.disabled = true
  feedback($('workspaceMessage'), '正在清理已结束的干净工作区…')
  try {
    const result = await request('/api/workspaces/prune', 'POST')
    await refreshWorkspaces()
    const removedCount = result.removed?.length || 0
    const skippedCount = result.skipped || 0
    feedback($('workspaceMessage'), '已清理 ' + removedCount + ' 个工作区' + (skippedCount ? '，保留 ' + skippedCount + ' 个活跃/有改动/待核验工作区' : ''))
  } catch (error) {
    feedback($('workspaceMessage'), '批量清理失败：' + error.message, true)
  } finally {
    btn.disabled = false
  }
})
`}
const panelTitles = { control: preview ? '节点概览' : '运行与连接', workspaces: '工作区管理', providers: preview ? '节点智能体' : '本机执行器' }
function showPanel(name) {
  const normalized = name === 'connections' ? 'control' : name
  const panels = document.querySelectorAll('[data-panel]')
  const target = Array.from(panels).some(p => p.dataset.panel === normalized) ? normalized : 'control'
  for (const panel of panels) panel.hidden = panel.dataset.panel !== target
  for (const nav of document.querySelectorAll('[data-nav]')) {
    if (nav.dataset.nav === target) nav.setAttribute('aria-current', 'page')
    else nav.removeAttribute('aria-current')
  }
  if ($('topbarTitle')) $('topbarTitle').textContent = panelTitles[target] || 'AgentHost 管理'
  if (target === 'control' && !preview) renderOverviewConnections()
  if (target === 'providers' && preview) void refreshProviders()
  if (target === 'workspaces') void refreshWorkspaces()
  if (location.hash !== '#' + target) history.replaceState(null, '', '#' + target)
}
function showConnTab(tab) {
  for (const btn of document.querySelectorAll('[data-conn-tab]')) {
    btn.setAttribute('aria-selected', String(btn.dataset.connTab === tab))
  }
  for (const mode of document.querySelectorAll('[data-mode-tab]')) {
    mode.hidden = tab !== 'all' && mode.dataset.modeTab !== tab
  }
}
for (const nav of document.querySelectorAll('[data-nav]')) {
  nav.addEventListener('click', () => showPanel(nav.dataset.nav))
}
for (const btn of document.querySelectorAll('[data-goto]')) {
  btn.addEventListener('click', () => showPanel(btn.dataset.goto))
}
for (const btn of document.querySelectorAll('[data-conn-tab]')) {
  btn.addEventListener('click', () => showConnTab(btn.dataset.connTab))
}
const mediaTheme = window.matchMedia?.('(prefers-color-scheme: dark)') || { matches: false, addEventListener() {} }
function applyTheme(choice) {
  const mode = choice === 'light' || choice === 'dark' ? choice : 'system'
  const resolved = mode === 'system' ? (mediaTheme.matches ? 'dark' : 'light') : mode
  document.documentElement.dataset.theme = resolved
  for (const btn of document.querySelectorAll('[data-theme-choice]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.themeChoice === mode))
  }
  try { localStorage.setItem('agenthost-theme', mode) } catch {}
}
for (const btn of document.querySelectorAll('[data-theme-choice]')) {
  btn.addEventListener('click', () => applyTheme(btn.dataset.themeChoice))
}
mediaTheme.addEventListener('change', () => {
  try {
    const saved = localStorage.getItem('agenthost-theme') || 'system'
    if (saved === 'system') applyTheme('system')
  } catch { applyTheme('system') }
})
try { applyTheme(localStorage.getItem('agenthost-theme') || 'system') } catch { applyTheme('system') }
${preview ? startPreview : String.raw`
let selfUpdateTarget = null
let selfUpdateBusy = false
function setSelfUpdateToast(text, mode = 'busy') {
  const node = $('actionToast')
  if (!node) return
  node.replaceChildren()
  if (mode === 'busy') {
    const spin = document.createElement('span')
    spin.className = 'toast-spin'
    spin.setAttribute('aria-hidden', 'true')
    node.append(spin)
  }
  const span = document.createElement('span')
  span.textContent = text
  node.append(span)
  node.className = 'toast' + (mode === 'error' ? ' error' : mode === 'ok' ? ' ok' : '')
  node.hidden = false
}
function hideSelfUpdateToastLater(delay = 3600) {
  setTimeout(() => {
    if (!selfUpdateBusy && $('actionToast')) $('actionToast').hidden = true
  }, delay)
}
async function checkSelfUpdate(refresh = false) {
  if (closed) return
  try {
    const info = await request('/api/self-update' + (refresh ? '?refresh=1' : ''))
    if (closed || !info) return
    const verEl = $('selfVersion')
    if (verEl && info.current) {
      verEl.textContent = 'v' + info.current
      verEl.title = info.registry ? 'AgentHost · ' + info.registry : 'AgentHost'
      verEl.hidden = false
    }
    const btn = $('selfUpdateBtn')
    if (!btn) return
    if (info.updateAvailable && info.latest) {
      selfUpdateTarget = info.latest
      btn.textContent = '⬇ 更新到 ' + info.latest
      btn.title = '当前 v' + info.current + '，点击通过 npm 更新到 v' + info.latest + ' 并重启'
      btn.disabled = selfUpdateBusy
      btn.hidden = false
    } else {
      selfUpdateTarget = null
      btn.hidden = true
    }
  } catch { /* non-blocking background version check */ }
}
async function waitForRestartAndReload() {
  for (let i = 0; i < 40; i++) {
    await new Promise(resolve => setTimeout(resolve, 1000))
    try {
      const res = await fetch('/api/status', { cache: 'no-store' })
      if (res.ok) { location.reload(); return }
    } catch { /* still restarting */ }
  }
  selfUpdateBusy = false
  setSelfUpdateToast('服务仍在重启，请稍后手动刷新页面', 'ok')
  hideSelfUpdateToastLater(6000)
}
$('selfUpdateBtn')?.addEventListener('click', async () => {
  if (!selfUpdateTarget || selfUpdateBusy || closed) return
  const target = selfUpdateTarget
  const current = $('selfVersion')?.textContent || ''
  if (!confirm('确认将 agent-host ' + current + ' 更新到 v' + target + '？\n运行中有任务时会拒绝强杀；更新成功后会自动重启服务。')) return
  selfUpdateBusy = true
  const btn = $('selfUpdateBtn')
  btn.disabled = true
  btn.textContent = '更新中…'
  setSelfUpdateToast('正在更新 AgentHost 到 v' + target + '…', 'busy')
  try {
    const result = await request('/api/self-update', 'POST', { version: target })
    setSelfUpdateToast(result.message || ('已更新到 v' + target), 'ok')
    if (result.restarting) {
      await waitForRestartAndReload()
      return
    }
    selfUpdateBusy = false
    btn.hidden = true
    void checkSelfUpdate(true)
    hideSelfUpdateToastLater(4500)
  } catch (e) {
    selfUpdateBusy = false
    btn.disabled = false
    btn.textContent = '⬇ 更新到 ' + target
    setSelfUpdateToast(e.message || '更新失败', 'error')
    hideSelfUpdateToastLater(6000)
  }
})
$('topbarRefresh')?.addEventListener('click', () => {
  void refreshStatus()
  void refreshProviders()
  void refreshWorkspaces()
  void checkSelfUpdate(true)
})
enhanceAllSelects()
showPanel(location.hash.replace(/^#/, ''))
void refreshProviders()
void checkSelfUpdate(false)
load()
statusTimer = setInterval(refreshStatus, 3000)
`}
`
}
