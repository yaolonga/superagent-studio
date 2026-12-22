export const providerActionsScript = String.raw`
let providerBusyId = null
let toastTimer = null

function showToast(text, state = 'info') {
  const node = $('actionToast')
  if (!node) return
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null }
  node.className = 'toast' + (state === 'error' ? ' error' : state === 'ok' ? ' ok' : '')
  node.replaceChildren()
  if (state === 'loading') {
    const spin = document.createElement('span')
    spin.className = 'toast-spin'
    node.append(spin)
  }
  const msg = document.createElement('span')
  msg.textContent = text
  node.append(msg)
  node.hidden = false
  if (state !== 'loading') {
    toastTimer = setTimeout(() => { node.hidden = true }, state === 'error' ? 7000 : 4500)
  }
}

async function runInstallProvider(provider, isUpgrade = false) {
  if (providerBusyId) return
  providerBusyId = provider.id
  const verb = isUpgrade ? '更新' : '安装'
  const progressText = '正在' + verb + ' ' + (provider.title || provider.id) + (provider.npmPackage ? '（' + provider.npmPackage + '）' : '') + '，请稍候…'
  feedback($('providerMessage'), progressText)
  showToast(progressText, 'loading')
  for (const btn of document.querySelectorAll('[data-install-btn], [data-uninstall-btn]')) {
    btn.disabled = true
    if (btn.dataset.installBtn === provider.id) btn.textContent = verb + '中…'
  }
  try {
    const res = await providerRequest('cli.install', provider.id)
    providerBusyId = null
    await refreshProviders(!preview)
    const doneText = res.message || ('已完成' + verb + ' ' + (provider.title || provider.id))
    feedback($('providerMessage'), doneText, 'ok')
    showToast(doneText, 'ok')
  } catch (error) {
    providerBusyId = null
    const errText = verb + '失败：' + error.message
    feedback($('providerMessage'), errText, true)
    showToast(errText, 'error')
    await refreshProviders().catch(() => {})
  } finally {
    providerBusyId = null
    for (const btn of document.querySelectorAll('[data-install-btn], [data-uninstall-btn]')) btn.disabled = false
  }
}

async function runUninstallProvider(provider) {
  if (providerBusyId) return
  const pkgHint = provider.npmPackage ? '（' + provider.npmPackage + '）' : ''
  if (!confirm('确认卸载 ' + (provider.title || provider.id) + pkgHint + '？将执行 npm 全局卸载并清理记录。')) return
  providerBusyId = provider.id
  const progressText = '正在卸载 ' + (provider.title || provider.id) + '…'
  feedback($('providerMessage'), progressText)
  showToast(progressText, 'loading')
  for (const btn of document.querySelectorAll('[data-install-btn], [data-uninstall-btn]')) {
    btn.disabled = true
    if (btn.dataset.uninstallBtn === provider.id) btn.textContent = '卸载中…'
  }
  try {
    const res = await providerRequest('cli.uninstall', provider.id)
    providerBusyId = null
    await refreshProviders(!preview)
    const doneText = res.message || ('已卸载 ' + (provider.title || provider.id))
    feedback($('providerMessage'), doneText, 'ok')
    showToast(doneText, 'ok')
  } catch (error) {
    providerBusyId = null
    const errText = '卸载失败：' + error.message
    feedback($('providerMessage'), errText, true)
    showToast(errText, 'error')
  } finally {
    providerBusyId = null
    for (const btn of document.querySelectorAll('[data-install-btn], [data-uninstall-btn]')) btn.disabled = false
  }
}

/* ===== Model Provider Config Dialog ===== */
const pmDialog = $('providerModelDialog')
let pmProvider = null
let pmCurrent = null
let pmFetchedModels = []
let pmRequest = 0

function parsePmModelsTextarea() {
  return $('pmModels').value.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean)
}

function getPmCandidateModels() {
  const seen = new Set()
  const list = []
  const push = m => {
    const clean = String(m || '').trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    list.push(clean)
  }
  for (const m of pmFetchedModels) push(m)
  for (const m of pmCurrent?.models || []) push(m)
  for (const m of parsePmModelsTextarea()) push(m)
  for (const m of pmProvider?.models || []) push(m)
  return list
}

function renderPmFetchedChips() {
  const box = $('pmFetchedBox')
  const chips = $('pmFetchedChips')
  if (!pmFetchedModels.length) {
    box.hidden = true
    chips.replaceChildren()
    return
  }
  box.hidden = false
  const selected = new Set(parsePmModelsTextarea())
  const def = $('pmModel').value.trim()
  if (def) selected.add(def)
  $('pmFetchedSummary').textContent = '已自动获取 ' + pmFetchedModels.length + ' 个可用模型（点击标签加入/移出可选列表）'
  chips.replaceChildren(...pmFetchedModels.slice(0, 120).map(modelId => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'model-chip mono' + (selected.has(modelId) ? ' is-selected' : '')
    btn.textContent = modelId
    btn.addEventListener('click', () => {
      const cur = parsePmModelsTextarea()
      const next = cur.includes(modelId) ? cur.filter(item => item !== modelId) : [...cur, modelId]
      $('pmModels').value = next.join('\n')
      if (!$('pmModel').value.trim()) $('pmModel').value = modelId
      renderPmFetchedChips()
    })
    return btn
  }))
}

enhanceCombobox($('pmModel'), () => getPmCandidateModels().map(m => ({ value: m, label: m })))

function updateProviderModelFields() {
  const isCustom = $('pmMode').value === 'provider'
  $('pmCustomFields').hidden = !isCustom
}

function renderProviderModelPreview(files) {
  const container = $('pmPreviewFiles')
  const details = $('pmPreviewDetails')
  if (!files || !files.length) {
    details.hidden = true
    container.replaceChildren()
    return
  }
  details.hidden = false
  container.replaceChildren(...files.map(file => {
    const block = document.createElement('div')
    block.className = 'preview-block'
    const header = document.createElement('div')
    header.className = 'muted mono'
    header.textContent = file.filename + ' · ' + file.path
    const pre = document.createElement('pre')
    pre.className = 'preview-code mono'
    pre.textContent = file.content
    block.append(header, pre)
    return block
  }))
}

async function openProviderModelDialog(provider) {
  const revision = ++pmRequest
  pmProvider = provider
  pmCurrent = null
  pmFetchedModels = []
  $('pmMode').value = 'cli'
  updateProviderModelFields()
  syncAllSelects(pmDialog)
  $('pmNote').textContent = $('pmConfigHome').textContent = ''
  $('pmApiKey').value = ''
  $('pmFetchModels').disabled = true
  $('pmFetchModels').textContent = '自动获取可用模型'
  renderProviderModelPreview([])
  renderPmFetchedChips()
  $('pmTitle').textContent = (provider.title || provider.id) + ' · 模型 Provider 配置'
  feedback($('pmFeedback'), '正在读取配置…')
  $('pmSave').disabled = true
  pmDialog.showModal()
  try {
    const view = await providerRequest('modelProvider.get', provider.id)
    if (revision !== pmRequest) return
    pmCurrent = view
    $('pmNote').textContent = view.note || ''
    $('pmConfigHome').textContent = preview ? '配置将保存在远程执行节点。' : '当前生效配置目录：' + view.configHome + '（格式：' + view.configFormatHint + '）'
    $('pmMode').value = view.mode || 'cli'
    const apiSelect = $('pmApi')
    const apiLabels = {
      'openai-responses': 'OpenAI Responses (/responses)',
      'openai-completions': 'OpenAI Chat Completions (/chat/completions)',
      'anthropic-messages': 'Anthropic Messages (/v1/messages)',
      'gemini-api': 'Gemini API（Google AI / 兼容反代）',
    }
    apiSelect.replaceChildren(...(view.supportedApis || []).map(api => new Option(apiLabels[api] || api, api)))
    apiSelect.value = view.api || view.supportedApis?.[0] || ''
    syncAllSelects(pmDialog)
    $('pmProviderName').value = view.providerName || ''
    $('pmBaseUrl').value = view.baseURL || ''
    $('pmApiKey').value = ''
    $('pmApiKey').placeholder = view.hasApiKey
      ? ('已保存密钥 ' + view.apiKeyPreview + '（留空则保持不变）')
      : '输入第三方 API Key / Auth Token'
    $('pmModel').value = view.model || ''
    $('pmModels').value = (view.models || []).join('\n')
    updateProviderModelFields()
    renderProviderModelPreview(view.previewFiles)
    feedback($('pmFeedback'), '')
    $('pmSave').disabled = false
    $('pmFetchModels').disabled = false
  } catch (error) {
    if (revision === pmRequest) feedback($('pmFeedback'), error.message, true)
  }
}

$('pmMode').addEventListener('change', updateProviderModelFields)
$('pmModels').addEventListener('input', renderPmFetchedChips)
$('pmModel').addEventListener('input', renderPmFetchedChips)
$('pmSelectAllModels').addEventListener('click', () => {
  if (!pmFetchedModels.length) return
  $('pmModels').value = pmFetchedModels.slice(0, 100).join('\n')
  if (!$('pmModel').value.trim()) $('pmModel').value = pmFetchedModels[0]
  renderPmFetchedChips()
})
$('pmClearSelectedModels').addEventListener('click', () => {
  $('pmModels').value = ''
  renderPmFetchedChips()
})
$('pmFetchModels').addEventListener('click', async () => {
  if (!pmProvider || !pmCurrent) return
  const revision = pmRequest
  const btn = $('pmFetchModels')
  const baseURL = $('pmBaseUrl').value.trim()
  if (!baseURL) {
    feedback($('pmFeedback'), '请先填写 Base URL 再获取可用模型', true)
    $('pmBaseUrl').focus()
    return
  }
  btn.disabled = true
  btn.textContent = '获取中…'
  feedback($('pmFeedback'), '正在向上游接口请求可用模型列表…')
  try {
    const res = await providerRequest('modelProvider.fetch', pmProvider.id, {
      api: $('pmApi').value,
      baseURL,
      apiKey: $('pmApiKey').value.trim(),
    })
    if (revision !== pmRequest) return
    pmFetchedModels = Array.isArray(res.models) ? res.models : []
    if (pmFetchedModels.length && !$('pmModel').value.trim()) {
      $('pmModel').value = pmFetchedModels[0]
    }
    if (pmFetchedModels.length && !parsePmModelsTextarea().length) {
      $('pmModels').value = pmFetchedModels.slice(0, 30).join('\n')
    }
    renderPmFetchedChips()
    feedback($('pmFeedback'), '已获取 ' + pmFetchedModels.length + ' 个可用模型，可在「默认模型」下拉框或下方标签直接选择', 'ok')
  } catch (error) {
    if (revision === pmRequest) feedback($('pmFeedback'), error.message, true)
  } finally {
    if (revision === pmRequest) {
      btn.disabled = false
      btn.textContent = '自动获取可用模型'
    }
  }
})
$('closePmDialog').addEventListener('click', () => pmDialog.close())
pmDialog.addEventListener('close', () => {
  pmRequest++
  $('pmApiKey').value = ''
  closeOpenDropdown()
})
$('pmSave').addEventListener('click', async () => {
  if (!pmProvider || !pmCurrent) return
  const revision = pmRequest
  $('pmSave').disabled = true
  feedback($('pmFeedback'), '正在保存并同步隔离配置目录…')
  try {
    const mode = $('pmMode').value
    const payload = mode === 'cli'
      ? { mode: 'cli' }
      : {
          mode: 'provider',
          providerName: $('pmProviderName').value.trim(),
          api: $('pmApi').value,
          baseURL: $('pmBaseUrl').value.trim(),
          apiKey: $('pmApiKey').value.trim(),
          model: $('pmModel').value.trim(),
          models: $('pmModels').value.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean),
        }
    const res = await providerRequest('modelProvider.save', pmProvider.id, payload)
    if (revision !== pmRequest) return
    pmCurrent = res.config
    $('pmApiKey').value = ''
    $('pmApiKey').placeholder = res.config.hasApiKey
      ? ('已保存密钥 ' + res.config.apiKeyPreview + '（留空则保持不变）')
      : '输入第三方 API Key / Auth Token'
    if (!preview) $('pmConfigHome').textContent = '当前生效配置目录：' + res.config.configHome + '（格式：' + res.config.configFormatHint + '）'
    renderProviderModelPreview(res.config.previewFiles)
    feedback($('pmFeedback'), res.message || '配置已保存', 'ok')
    void refreshProviders()
  } catch (error) {
    if (revision === pmRequest) feedback($('pmFeedback'), error.message, true)
  } finally {
    if (revision === pmRequest) $('pmSave').disabled = false
  }
})

/* ===== Interactive CLI Auth Terminal Dialog ===== */
const authDialog = $('authTerminalDialog')
let authSocket = null
let authTerminal = null
let authResizeObserver = null
let authInputDisposable = null
let xtermLoadPromise = null
let authRequest = 0
const authLinks = new Set()

function ensureXtermLoaded() {
  if (window.Terminal && window.FitAddon?.FitAddon) return Promise.resolve()
  if (xtermLoadPromise) return xtermLoadPromise
  xtermLoadPromise = new Promise((resolve, reject) => {
    if (!document.querySelector('link[data-xterm-css]')) {
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.href = terminalAsset('xterm.css')
      link.dataset.xtermCss = '1'
      document.head.append(link)
    }
    const loadScript = src => new Promise((res, rej) => {
      const s = document.createElement('script')
      s.src = src
      s.onload = () => res()
      s.onerror = () => rej(new Error('加载终端组件失败，请刷新后重试。'))
      document.head.append(s)
    })
    loadScript(terminalAsset('xterm.js'))
      .then(() => loadScript(terminalAsset('xterm-addon-fit.js')))
      .then(() => {
        if (!window.Terminal || !window.FitAddon?.FitAddon) throw new Error('终端组件初始化失败')
        resolve()
      })
      .catch(err => {
        xtermLoadPromise = null
        reject(err)
      })
  })
  return xtermLoadPromise
}

function collectAuthLinks(raw) {
  const plain = String(raw || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  const urls = plain.match(/https?:\/\/[^\s"'<>)\]]+/g) || []
  let added = false
  for (const u of urls) {
    const clean = u.replace(/[.,;:!?]+$/, '')
    if (!authLinks.has(clean)) { authLinks.add(clean); added = true }
  }
  if (added) renderAuthLinks()
}

function renderAuthLinks() {
  const bar = $('authTermLinks')
  if (!authLinks.size) { bar.hidden = true; bar.replaceChildren(); return }
  bar.hidden = false
  const label = document.createElement('span')
  label.className = 'muted'
  label.textContent = '检测到授权链接：'
  const items = [...authLinks].slice(-3).map(url => {
    const a = document.createElement('a')
    a.href = url
    a.target = '_blank'
    a.rel = 'noopener noreferrer'
    a.className = 'auth-link mono'
    a.textContent = url
    return a
  })
  bar.replaceChildren(label, ...items)
}

function teardownAuthTerminal(refresh = false) {
  authRequest++
  if (authResizeObserver) { authResizeObserver.disconnect(); authResizeObserver = null }
  if (authInputDisposable) { authInputDisposable.dispose(); authInputDisposable = null }
  if (authSocket) {
    const sock = authSocket
    authSocket = null
    try { sock.close() } catch { /* ignore */ }
  }
  if (authTerminal) {
    try { authTerminal.dispose() } catch { /* ignore */ }
    authTerminal = null
  }
  $('authTermHost').replaceChildren()
  authLinks.clear()
  renderAuthLinks()
  if (refresh && (!preview || !disconnected)) void refreshProviders(preview)
}

async function openAuthTerminalDialog(provider) {
  teardownAuthTerminal(false)
  const revision = authRequest
  $('authTermIcon').src = cliIcons.get(provider.id) || cliIcons.get('default')
  $('authTermTitle').textContent = (provider.title || provider.id) + ' · CLI 登录'
  $('authTermStatus').className = 'status warn'
  $('authTermStatus').textContent = '连接中'
  $('authTermFeedback').textContent = '正在加载交互式终端并连接 AgentHost…'
  authDialog.showModal()

  try {
    await ensureXtermLoaded()
    if (revision !== authRequest || !authDialog.open) return
    const host = $('authTermHost')
    host.replaceChildren()
    const terminal = new window.Terminal({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.25,
      scrollback: 3000,
      convertEol: false,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      theme: { background: '#10131a', foreground: '#e7eaf0', cursor: '#f4f6fb' },
    })
    const fit = new window.FitAddon.FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)
    authTerminal = terminal
    requestAnimationFrame(() => { try { fit.fit() } catch {} })

    let ready = false

    const sendResize = () => {
      if (ready && terminal.cols > 0 && terminal.rows > 0) {
        socket.send({ type: 'resize', cols: terminal.cols, rows: terminal.rows })
      }
    }
    if (typeof ResizeObserver !== 'undefined') {
      authResizeObserver = new ResizeObserver(() => {
        try { fit.fit() } catch {}
        sendResize()
      })
      authResizeObserver.observe(host)
    }
    authInputDisposable = terminal.onData(data => {
      if (ready) socket.send({ type: 'input', data })
    })

    const socket = loginChannel(provider.id, msg => {
      if (revision !== authRequest) return
      if (msg.type === 'ready') {
        ready = true
        $('authTermStatus').className = 'status live'
        $('authTermStatus').textContent = '运行中'
        $('authTermFeedback').textContent = '登录终端运行中'
        if (msg.instructions) {
          terminal.writeln('\x1b[90m' + msg.instructions + '\x1b[0m')
          terminal.writeln('')
        }
        try { fit.fit() } catch {}
        sendResize()
        terminal.focus()
      } else if (msg.type === 'output') {
        terminal.write(msg.data)
        collectAuthLinks(msg.data)
      } else if (msg.type === 'exit') {
        ready = false
        $('authTermStatus').className = msg.exitCode === 0 ? 'status live' : 'status warn'
        $('authTermStatus').textContent = '已退出 (' + msg.exitCode + ')'
        $('authTermFeedback').textContent = 'CLI 已退出（退出码 ' + msg.exitCode + (msg.signal ? ('，信号 ' + msg.signal) : '') + '）。关闭窗口后会重新检测认证状态。'
      } else if (msg.type === 'error') {
        ready = false
        $('authTermStatus').className = 'status err'
        $('authTermStatus').textContent = '启动失败'
        $('authTermFeedback').textContent = msg.message || '登录终端启动失败'
        terminal.writeln('\r\n\x1b[31m[AgentHost] ' + (msg.message || '登录终端异常结束') + '\x1b[0m')
      }
    }, message => {
      if (revision !== authRequest) return
      ready = false
      teardownAuthTerminal()
      $('authTermStatus').className = 'status err'
      $('authTermStatus').textContent = '连接失败'
      $('authTermFeedback').textContent = message
    })
    authSocket = socket
  } catch (error) {
    if (revision !== authRequest) return
    teardownAuthTerminal()
    $('authTermStatus').className = 'status err'
    $('authTermStatus').textContent = '启动失败'
    $('authTermFeedback').textContent = error.message
  }
}

$('closeAuthDialog').addEventListener('click', () => authDialog.close())
$('authTermDone').addEventListener('click', () => authDialog.close())
authDialog.addEventListener('close', () => { teardownAuthTerminal(true) })
window.addEventListener('pagehide', () => { if (authDialog.open) teardownAuthTerminal() })

/* ===== Local Model Test Dialog ===== */
const mtDialog = $('modelTestDialog')
let mtProvider = null
let mtPending

enhanceCombobox($('mtModel'), () => {
  const defLabel = mtProvider?.defaultModel
    ? ('留空使用默认模型 · ' + mtProvider.defaultModel)
    : '留空使用当前默认模型'
  const models = Array.isArray(mtProvider?.models) ? mtProvider.models : []
  return [
    { value: '', label: defLabel },
    ...models.map(m => ({ value: m, label: m })),
  ]
})

function openModelTestDialog(provider) {
  mtProvider = provider
  $('mtTitle').textContent = (provider.title || provider.id) + ' · 模型测试'
  $('mtModel').value = ''
  $('mtModel').placeholder = provider.defaultModel
    ? ('留空使用默认模型：' + provider.defaultModel + '（点击下拉选择）')
    : '留空使用默认模型（点击下拉选择）'
  $('mtSample').value = 'reply'
  syncAllSelects(mtDialog)
  $('mtResult').hidden = true
  $('mtResult').textContent = ''
  feedback($('mtFeedback'), '')
  $('mtRun').disabled = false
  mtDialog.showModal()
}

$('closeMtDialog').addEventListener('click', () => mtDialog.close())
mtDialog.addEventListener('close', () => { closeOpenDropdown(); mtPending?.abort() })
$('mtRun').addEventListener('click', async () => {
  if (!mtProvider) return
  const controller = mtPending = new AbortController()
  $('mtRun').disabled = true
  $('mtResult').hidden = true
  feedback($('mtFeedback'), '正在调用执行机上的 CLI 进行模型测试，请稍候…')
  try {
    const res = await providerRequest('modelTest.run', mtProvider.id, {
      sample: $('mtSample').value,
      model: $('mtModel').value.trim() || undefined,
    }, controller.signal)
    if (controller.signal.aborted) return
    const r = res.result || {}
    const passed = r.status === 'passed'
    feedback(
      $('mtFeedback'),
      passed
        ? ('测试通过 · 模型：' + (r.model || 'CLI 默认') + ' · 耗时 ' + (r.durationMs ?? 0) + 'ms')
        : ('测试未通过（' + (r.error?.code || r.status || 'failed') + '）：' + (r.error?.message || r.output || '未返回预期结果')),
      passed ? 'ok' : 'error',
    )
    if (r.output) {
      $('mtResult').hidden = false
      $('mtResult').textContent = r.output
    }
  } catch (error) {
    if (!controller.signal.aborted) feedback($('mtFeedback'), '测试失败：' + error.message, true)
  } finally {
    if (!controller.signal.aborted) $('mtRun').disabled = false
  }
})
`
