/** Trusted page fragments. Node data is inserted using textContent, never in the HTML template. */
export const previewOverview = `<div id="previewMessage" class="feedback" role="status"></div>
    <section data-panel="control">
      <div class="section-head"><div class="section-head-left">
        <div class="section-title-row"><h2 id="previewNode">节点概览</h2><span class="status">只读预览</span></div>
        <p id="previewScope" class="muted">正在通过当前连接读取节点信息…</p>
      </div></div>
      <div class="node-meta-card"><div class="workspace-facts" id="previewFacts" style="border:0;padding:0"></div></div>
    </section>`

export const previewClient = String.raw`
let disconnected = false
const target = new URL(location.href)
const changed = '节点连接已断开或已更换，请从节点列表重新打开管理页。'
async function request(path) {
  const resource = { '/api/providers': 'providers', '/api/workspaces': 'workspaces', '/api/status': 'status' }[path]
  if (disconnected || !resource) throw Error(changed)
  const url = new URL(target)
  url.hash = ''
  url.searchParams.set('resource', resource)
  const response = await fetch(url, { method: 'GET', cache: 'no-store', redirect: 'error', headers: { 'x-orchestrator-request': '1' } })
  if (response.status === 409 || response.status === 401 || response.status === 403) {
    disconnected = true
    $('status').className = 'status warn'
    $('status').textContent = '连接已失效'
    feedback($('previewMessage'), response.status === 409 ? changed : '无法访问节点，请重新登录后打开管理页。', true)
    for (const panel of document.querySelectorAll('[data-panel]')) panel.hidden = true
    for (const el of document.querySelectorAll('[data-nav], #topbarRefresh')) el.disabled = true
    throw Error(changed)
  }
  if (!response.ok || disconnected) throw Error('暂时无法读取节点数据，请稍后刷新。')
  return response.json()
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
$('probeProviders').addEventListener('click', () => void refreshProviders())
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
