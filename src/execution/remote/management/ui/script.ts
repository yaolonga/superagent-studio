import { cliIcons } from '../../../providers/shared/cli-presentation.ts'
import { agentConfigScript } from './agent-config.ts'

export const script = String.raw`
const $ = id => document.getElementById(id)
const cliIcons = new Map(${JSON.stringify([...cliIcons])})
let config, addresses = []
let closed = false
async function request(path, method = 'GET', body) {
  const response = await fetch(path, {
    method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const data = await response.json()
  if (!response.ok) throw Error(data.error || response.statusText)
  return data
}
function feedback(node, text, error = false) {
  node.textContent = text
  node.className = 'feedback' + (error ? ' error' : '')
}
function providerRow(provider, previous) {
  const item = document.createElement('details')
  item.className = 'provider'
  item.dataset.provider = provider.id
  item.open = previous.has(provider.id)
  const heading = document.createElement('summary')
  const icon = document.createElement('img')
  icon.width = icon.height = 22
  icon.alt = ''
  icon.src = cliIcons.get(provider.id) || cliIcons.get('default')
  const label = document.createElement('strong')
  label.className = 'spacer'
  label.textContent = provider.title || provider.id
  const badge = document.createElement('span')
  badge.className = provider.available ? 'status on' : 'status'
  badge.textContent = provider.available ? '已检测到' : '暂不可用'
  heading.append(icon, label, badge)
  item.append(heading)
  const line = (value, style = 'muted') => {
    const element = document.createElement('p')
    element.className = style
    element.textContent = value
    item.append(element)
  }
  if (provider.binary) line('路径　' + provider.binary)
  if (provider.version) line('版本　' + provider.version)
  if (provider.source && provider.source !== 'none') line('来源　' + provider.source)
  if (provider.checkedAt) line('检测时间　' + new Date(provider.checkedAt).toLocaleString())
  if (provider.error) line(provider.error, 'error')
  if (!provider.available && !provider.error) line('请确认 CLI 已安装，且 AgentHost 的运行环境能找到它。')
  const caps = provider.capabilities
  if (provider.available && caps) {
    const values = list => list?.length ? list.join('、') : '无'
    line('输入　' + values(caps.inputModes) + '　·　恢复　' + values(caps.resume) + '　·　取消　' + caps.cancellation)
    line('工具　' + values(caps.toolBridges) + '　·　图片　' + values(caps.images) + '　·　子智能体　' + caps.subagents)
  }
  if (provider.available && provider.connection === 'acp' && !caps?.resume.includes('native-session')) line('原生会话恢复待 ACP 握手确认。')
  if (provider.available && provider.configurable) {
    const actions = document.createElement('div')
    actions.className = 'actions'
    const configButton = document.createElement('button')
    configButton.type = 'button'
    configButton.textContent = '配置执行默认值'
    configButton.addEventListener('click', () => openAgentConfig(provider))
    actions.append(configButton)
    item.append(actions)
  }
  return item
}
let detection = 0
async function refreshProviders() {
  const id = ++detection
  $('probeProviders').disabled = true
  feedback($('providerMessage'), '正在检测本机 CLI…')
  try {
    const { providers } = await request('/api/providers')
    if (id !== detection) return
    const previous = new Set([...document.querySelectorAll('.provider[open]')].map(item => item.dataset.provider))
    const available = [], missing = []
    for (const provider of providers) (provider.available ? available : missing).push(providerRow(provider, previous))
    $('providers').replaceChildren(...available)
    $('unavailableItems').replaceChildren(...missing)
    $('unavailableProviders').hidden = !missing.length
    $('unavailableCount').textContent = '查看暂不可用的 CLI（' + missing.length + '）'
    $('providerCount').textContent = '已检测到 ' + available.length + ' / ' + providers.length
    if ($('navProviderBadge')) $('navProviderBadge').textContent = String(available.length)
    feedback($('providerMessage'), available.length ? '' : '当前未检测到可用的 CLI。')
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
  renderOverviewConnections()
}
function renderOverviewConnections() {
  const container = $('overviewConnections')
  if (!container) return
  const nodeId = $('nodeId')?.value.trim() || '自动生成'
  const stateDir = $('stateDir')?.value.trim() || '~/.dsh-agent-host'
  if ($('overviewNodeId')) $('overviewNodeId').textContent = nodeId
  if ($('overviewStateDir')) $('overviewStateDir').textContent = stateDir
  if ($('sidebarPath')) $('sidebarPath').textContent = stateDir
  if ($('topbarNode')) {
    $('topbarNode').textContent = nodeId
    $('topbarNode').hidden = nodeId === '自动生成'
  }
  const serverCount = collectServers().filter(s => s.url).length
  const items = [
    {
      tab: 'listen', title: '作为服务端 · 接收 SuperAgent 连接',
      on: $('listenEnabled').checked,
      detail: $('listenEnabled').checked
        ? ($('listenHost').value.trim() || '127.0.0.1') + ':' + ($('listenPort').value.trim() || '19840')
        : '未开启本机监听端口',
    },
    {
      tab: 'servers', title: '作为客户端 · 主动连接 SuperAgent',
      on: $('serversEnabled').checked,
      detail: $('serversEnabled').checked
        ? (serverCount ? '已配置 ' + serverCount + ' 个 SuperAgent 地址' : '已开启，请添加目标地址')
        : '未开启主动外连',
    },
    {
      tab: 'hub', title: '连接 Manager Hub',
      on: $('hubEnabled').checked,
      detail: $('hubEnabled').checked
        ? ($('hubUrl').value.trim() || '已开启，请填写 Hub 地址')
        : '未接入 Manager Hub',
    },
  ]
  container.replaceChildren(...items.map(item => {
    const row = document.createElement('div')
    row.className = 'row-card'
    const main = document.createElement('div')
    main.className = 'row-card-main'
    const title = document.createElement('div')
    title.className = 'row-card-title'
    const name = document.createElement('span')
    name.textContent = item.title
    const badge = document.createElement('span')
    badge.className = item.on ? 'status on' : 'status'
    badge.textContent = item.on ? '已开启' : '未开启'
    title.append(name, badge)
    const detail = document.createElement('div')
    detail.className = 'muted mono'
    detail.textContent = item.detail
    main.append(title, detail)
    const action = document.createElement('button')
    action.type = 'button'
    action.className = 'sm'
    action.textContent = '配置'
    action.addEventListener('click', () => {
      showPanel('connections')
      showConnTab(item.tab)
    })
    row.append(main, action)
    return row
  }))
}
function destination(address) {
  try {
    const url = new URL(address.value.trim())
    if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) return undefined
    // Hub registration always uses the same path, regardless of how the base URL was entered.
    return address.id === 'hubUrl' ? new URL('/ws/execution-hub/node', url).href : url.href
  } catch { return undefined }
}
function bindToken(address, token, saved) {
  token.value = saved || ''
  const key = () => destination(address) || 'draft:' + address.value.trim()
  let bound = token.value ? key() : undefined
  const check = () => {
    if (bound && bound !== key()) {
      token.value = ''
      token.placeholder = '地址已变更，请重新填写'
      bound = undefined
      if (address.id === 'hubUrl') $('hubAgentConfigAccess').value = ''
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
  row.querySelector('.url').value = server.url || ''
  bindToken(row.querySelector('.url'), row.querySelector('.token'), server.token)
  row.querySelector('button').addEventListener('click', () => row.remove())
  $('servers').append(row)
}
function collectServers() {
  return [...$('servers').querySelectorAll('.server')].map(row => ({
    url: row.querySelector('.url').value.trim(), token: row.querySelector('.token').value.trim(),
  })).filter(server => server.url || server.token)
}
function loadConfig(c) {
  config = c
  $('stateDir').value = c.stateDir || ''
  $('nodeId').value = c.nodeId || ''
  $('listenEnabled').checked = !!c.listen && c.listen.enabled !== false
  $('serversEnabled').checked = c.serversEnabled ?? !!c.servers?.length
  $('hubEnabled').checked = !!c.hub && c.hub.enabled !== false
  $('listenHost').value = c.listen?.host || '127.0.0.1'
  $('listenPort').value = c.listen?.port || '19840'
  $('listenToken').value = c.listen?.token || ''
  $('hubUrl').value = c.hub?.endpointUrl || ''
  $('hubAgentConfigAccess').value = c.hub?.agentConfigAccess || ''
  $('hubModelTestEnabled').checked = c.hub?.agentModelTestEnabled !== false
  bindToken($('hubUrl'), $('hubToken'), c.hub?.token)
  $('servers').replaceChildren()
  for (const server of c.servers || []) addServer(server)
  if (!c.servers?.length) addServer()
  updateModes()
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
const actionIdleText = { start: '启动', restart: '重启', stop: '停止' }
const actionBusyText = { start: '启动中…', restart: '重启中…', stop: '停止中…' }
function syncControlButtons(s, busyAction) {
  const buttons = document.querySelectorAll('[data-action]')
  const execution = s?.state === 'running' ? s.execution : undefined
  const isRunning = !!s?.running && (!execution || execution === 'running')
  const isTransitional = s?.state === 'starting' || s?.state === 'stopping' || execution === 'starting'
  const allowStart = !closed && !actionPending && !!s && !isTransitional && !isRunning
  const allowRestart = !closed && !actionPending && !!s && !isTransitional && isRunning
  const allowStop = !closed && !actionPending && !!s?.running && !isTransitional
  for (const button of buttons) {
    const action = button.dataset.action
    if (busyAction === action) button.textContent = actionBusyText[action] || button.textContent
    else if (!actionPending && actionIdleText[action]) button.textContent = actionIdleText[action]
    if (action === 'start') button.disabled = !allowStart
    else if (action === 'restart') button.disabled = !allowRestart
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
    const status = ({ 'needs-config': '待配置', starting: '启动中', running: '运行中', failed: '执行器启动失败' })[execution]
      || ({ starting: '启动中', running: '运行中', stopping: '停止中', stopped: '已停止' })[s.state]
    $('status').textContent = status || '状态未知'
    $('status').className = 'status ' + (s.running && (!execution || execution === 'running') ? 'on' : '')
    $('pid').textContent = s.pid ? 'PID ' + s.pid : ''
    $('executionError').textContent = s.executionError || ''
    $('executionError').hidden = !s.executionError
    syncControlButtons(s)
  } catch (e) {
    if (closed) return
    lastStatus = null
    $('status').textContent = '状态未知'
    $('status').className = 'status'
    $('pid').textContent = ''
    syncControlButtons(null)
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
    if (config.listen || $('listenEnabled').checked || $('listenToken').value.trim()) {
      next.listen = {
        ...config.listen, enabled: $('listenEnabled').checked, host: $('listenHost').value.trim(),
        port: Number($('listenPort').value), token: $('listenToken').value.trim(),
      }
    }
    if (config.hub || $('hubEnabled').checked || $('hubUrl').value.trim() || $('hubToken').value.trim()) {
      next.hub = {
        ...config.hub, enabled: $('hubEnabled').checked,
        endpointUrl: $('hubUrl').value.trim(), token: $('hubToken').value.trim(),
        agentConfigAccess: $('hubAgentConfigAccess').value || undefined,
        agentModelTestEnabled: $('hubModelTestEnabled').checked,
      }
    }
    const result = await request('/api/config', 'PUT', next)
    if (result.config.stateDir !== config.stateDir) void refreshProviders()
    loadConfig(result.config)
    feedback($('saveMessage'), '配置已保存，请启动或重启 AgentHost 使配置生效')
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
      clearInterval(statusTimer)
      $('status').textContent = '已停止'
      $('status').className = 'status'
      $('pid').textContent = ''
      $('executionError').hidden = true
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
for (const id of ['listenEnabled', 'serversEnabled', 'hubEnabled']) $(id).addEventListener('change', updateModes)
for (const id of ['stateDir', 'nodeId', 'listenHost', 'listenPort', 'hubUrl']) $(id).addEventListener('input', updateModes)
$('addServer').addEventListener('click', () => addServer())
$('save').addEventListener('click', save)
$('probeProviders').addEventListener('click', refreshProviders)
${agentConfigScript}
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
    empty.textContent = workspaceSnapshot.length ? '没有符合筛选条件的工作区。' : '当前 state 文件夹下没有发现工作区目录。'
    $('workspaceCards').replaceChildren(empty)
  } else $('workspaceCards').replaceChildren(...visible.map(workspaceCard))
}
async function refreshWorkspaces() {
  const requestId = ++workspaceRequest
  $('refreshWorkspaces').disabled = true
  feedback($('workspaceMessage'), '正在读取本机工作区…')
  try {
    const result = await request('/api/workspaces')
    if (requestId !== workspaceRequest) return
    workspaceSnapshot = result.workspaces || []
    const messages = []
    if (!result.ledgerAvailable) messages.push('没有可识别的本机执行账本；未关联账本的目录会标记为“归属待核验”。')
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
const panelTitles = { control: '总览与运行', workspaces: '工作区管理', providers: '本机执行器', connections: '连接配置' }
function showPanel(name) {
  const panels = document.querySelectorAll('[data-panel]')
  const target = Array.from(panels).some(p => p.dataset.panel === name) ? name : 'control'
  for (const panel of panels) panel.hidden = panel.dataset.panel !== target
  for (const nav of document.querySelectorAll('[data-nav]')) {
    if (nav.dataset.nav === target) nav.setAttribute('aria-current', 'page')
    else nav.removeAttribute('aria-current')
  }
  if ($('topbarTitle')) $('topbarTitle').textContent = panelTitles[target] || 'AgentHost 管理'
  if (target === 'control') renderOverviewConnections()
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
$('topbarRefresh')?.addEventListener('click', () => {
  void refreshStatus()
  void refreshProviders()
  void refreshWorkspaces()
})
showPanel(location.hash.replace(/^#/, ''))
void refreshProviders()
load()
statusTimer = setInterval(refreshStatus, 3000)
`
