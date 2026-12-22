/** Trusted page fragments. Node data is inserted using textContent, never in the HTML template. */
export const previewOverview = `<div id="previewMessage" class="feedback" role="status"></div>
    <section data-panel="control">
      <div class="section-head"><div class="section-head-left">
        <div class="section-title-row"><h2 id="previewNode">节点概览</h2><span class="status" id="accessBadge">只读预览</span></div>
        <p id="previewScope" class="muted">正在通过当前连接读取节点信息…</p>
      </div></div>
      <div class="node-meta-card"><div class="workspace-facts" id="previewFacts" style="border:0;padding:0"></div></div>
    </section>`

export const previewClient = String.raw`
let disconnected = false
let management = { access: 'read' }
function canManage() { return !disconnected && (management.access === 'agents' || management.access === 'full') }
function canSendSecrets() { return canManage() && management.secure && window.isSecureContext }
function showPermissions(info) {
  const previous = management
  management = { access: info.access || 'read', secure: !!info.secure, defaults: !!info.defaults, modelTest: !!info.modelTest }
  const label = { read: '只读预览', agents: '智能体管理', full: '完整管理' }[management.access]
  $('accessBadge').textContent = label
  $('remoteAccess').textContent = '远程节点 · ' + label
  $('probeProviders').textContent = canManage() ? '重新检测' : '刷新列表'
  const hints = []
  if (!canManage()) hints.push('当前连接只读。请在 AgentHost 的「运行与连接」中将该连接的管理页权限设为「智能体管理」或「完整管理」，再重新打开此页。')
  else {
    hints.push('更改将应用于此节点，可能影响其他项目。')
    if (!canSendSecrets()) hints.push('CLI 登录和模型 Provider 需安全连接。节点通道请使用 WSS 或本机回环地址，并通过 HTTPS 或本机地址打开管理页。')
    if (!management.defaults) hints.push('此连接未授权修改执行默认值。')
    if (!management.modelTest) hints.push('此连接未开放模型测试。')
  }
  $('providerHint').textContent = hints.join('')
  if (Object.keys(management).some(key => previous[key] !== management[key])) {
    if (latestProviders.length) renderProviderLists(latestProviders)
    if (workspaceSnapshot.length) renderWorkspaces()
  }
}
const target = new URL(location.href)
target.hash = ''
const changed = '节点连接已断开或已更换，请从节点列表重新打开管理页。'
async function callNode(url, data, signal) {
  if (disconnected) throw Error(changed)
  const headers = { 'x-orchestrator-request': '1' }
  if (data) headers['content-type'] = 'application/json'
  const response = await fetch(url, { method: data ? 'POST' : 'GET', cache: 'no-store', redirect: 'error', headers,
    body: data ? JSON.stringify(data) : undefined, keepalive: data?.action === 'auth.close', signal })
  if (response.status === 409 || response.status === 401 || (!data && response.status === 403)) {
    disconnected = true
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close()
    $('status').className = 'status warn'
    $('status').textContent = '连接已失效'
    feedback($('previewMessage'), response.status === 409 ? changed : '无法访问节点，请重新登录后打开管理页。', true)
    for (const panel of document.querySelectorAll('[data-panel]')) panel.hidden = true
    for (const el of document.querySelectorAll('[data-nav], #topbarRefresh')) el.disabled = true
    throw Error(changed)
  }
  if (disconnected) throw Error(changed)
  const result = await response.json().catch(() => null)
  if (!response.ok || !result) throw Error(result?.error?.message || result?.error || '节点暂时无法处理请求，请稍后重试。')
  return result
}
async function request(path) {
  const resource = { '/api/providers': 'providers', '/api/workspaces': 'workspaces', '/api/status': 'status' }[path]
  if (!resource) throw Error('当前连接不支持此操作')
  const url = new URL(target)
  url.searchParams.set('resource', resource)
  return callNode(url)
}
async function providerRequest(action, providerId, body, signal) {
  if (!canManage()) throw Error(disconnected ? changed : '该连接只允许查看')
  if ((action.startsWith('auth.') || action.startsWith('modelProvider.')) && !canSendSecrets()) throw Error('该操作需要安全连接')
  return callNode(target, { action, providerId, body }, signal)
}
function terminalAsset(name) {
  const url = new URL(target)
  url.searchParams.set('asset', name)
  return url.href
}
// A single ordered input stream and one outstanding long poll per login session.
function loginChannel(providerId, receive, fail) {
  let sessionId, done = false, queue = Promise.resolve(), buffered = 0
  const polling = new AbortController()
  function close() {
    if (done) return
    done = true
    polling.abort()
    if (sessionId) void providerRequest('auth.close', providerId, { sessionId }).catch(() => {})
  }
  function onError(error) {
    if (done) return
    close()
    fail(error.message || '登录终端已断开')
  }
  async function open() {
    const session = await providerRequest('auth.open', providerId)
    sessionId = session.sessionId
    if (done) return providerRequest('auth.close', providerId, { sessionId })
    receive({ type: 'ready', instructions: session.instructions })
    while (!done) {
      const { events } = await providerRequest('auth.poll', providerId, { sessionId }, polling.signal)
      for (const event of events) {
        if (done) return
        receive(event)
        if (event.type === 'exit' || event.type === 'error') { close(); return }
      }
    }
  }
  function send(message) {
    if (done || !sessionId) return
    const { type, data, cols, rows } = message
    if (data?.length > 8192 || buffered + (data?.length || 0) > 8192) {
      onError(Error('终端输入过长，请重新登录并分段粘贴。'))
      return
    }
    buffered += data?.length || 0
    queue = queue.then(async () => {
      if (done) return
      if (type === 'resize') {
        await providerRequest('auth.resize', providerId, { sessionId, cols: Math.min(300, Math.max(2, cols)), rows: Math.min(120, Math.max(1, rows)) })
      } else {
        const chars = Array.from(data)
        for (let i = 0; i < chars.length && !done; i += 2048) {
          const chunk = chars.slice(i, i + 2048).join('')
          await providerRequest('auth.input', providerId, { sessionId, data: chunk })
          buffered -= chunk.length
        }
      }
    }).catch(onError)
  }
  void open().catch(onError)
  return { send, close }
}
let refreshing = false
async function refreshPreview() {
  if (refreshing || disconnected) return
  refreshing = true
  try {
    const info = await request('/api/status')
    if (disconnected) return
    document.title = info.nodeId + ' · AgentHost 管理'
    $('status').textContent = '在线'
    $('status').className = 'status on'
    $('topbarNode').hidden = false
    $('topbarNode').textContent = info.nodeId
    $('previewNode').textContent = info.hostname || info.nodeId
    showPermissions(info)
    $('previewScope').textContent = info.scope === 'hub' ? '工作区仅显示已绑定此 Hub 的项目。' : '工作区仅显示当前项目。'
    const version = item => item.available ? (item.version || '可用') : '不可用'
    $('previewFacts').replaceChildren(...[
      ['节点 ID', info.nodeId], ['操作系统', info.platform + ' · ' + info.arch], ['AgentHost 版本', info.agentHostVersion],
      ['节点运行中的任务', String(info.runningCount)], ['Git', version(info.git)], ['Git LFS', version(info.lfs)],
    ].map(([label, value]) => workspaceFact(label, value)))
    feedback($('previewMessage'), '')
  } catch {
    if (disconnected) return
    $('status').textContent = '暂不可用'
    $('status').className = 'status warn'
    feedback($('previewMessage'), '节点暂时无响应，当前显示的是上次读取的内容。请稍后刷新。', true)
  } finally { refreshing = false }
}
`

export const startPreview = String.raw`
enhanceAllSelects()
$('probeProviders').addEventListener('click', () => void refreshProviders(true))
$('topbarRefresh').addEventListener('click', () => {
  void refreshPreview()
  if (location.hash === '#providers') void refreshProviders()
  if (location.hash === '#workspaces') void refreshWorkspaces()
})
showPanel(location.hash.slice(1))
void refreshPreview()
const timer = setInterval(() => {
  if (disconnected) clearInterval(timer)
  else if (!document.hidden) void refreshPreview()
}, 15000)
`
