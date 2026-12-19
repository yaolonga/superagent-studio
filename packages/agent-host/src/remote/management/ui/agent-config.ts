export const agentConfigScript = String.raw`
const configDialog = $('agentConfigDialog')
const configFields = $('agentConfigFields')
const configFeedback = $('agentConfigFeedback')
const configSave = $('saveAgentConfig')
const configReload = $('reloadAgentConfig')
let configProvider, providerConfig, configRequest = 0
const authLabels = { 'known-valid': '已检测到本机认证', required: '需要在执行机登录', unknown: '本机认证状态未知' }

function agentConfigUrl() { return '/api/providers/' + encodeURIComponent(configProvider.id) + '/config' }
async function fetchAgentConfig(method = 'GET', body) {
  const response = await fetch(agentConfigUrl(), {
    method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  }).then(res => res.json())
  if (!response.ok) throw Error(response.error?.message || '节点配置暂不可用')
  return response.result
}
function refreshModelChoices(form) {
  const model = configFields.querySelector('[data-config-field="model"]')?.value.trim() || form.nativeDefaultModel
  const choices = form.modelChoices?.find(item => item.model === model)?.fields
  for (const field of form.schema.fields) {
    if (field.kind !== 'select') continue
    const input = configFields.querySelector('[data-config-field="' + field.key + '"]')
    const selected = input.dataset.selected ?? input.value
    delete input.dataset.selected
    const allowed = choices?.[field.key]
    const options = allowed ? field.options.filter(option => allowed.includes(option.value)) : field.options
    input.replaceChildren(input.options[0], ...options.map(option => new Option(option.label, option.value)))
    if (selected && !options.some(option => option.value === selected)) {
      const stale = new Option(selected + '（已不可选）', selected)
      stale.disabled = true
      input.add(stale)
    }
    input.value = selected
    syncSelectUi(input)
  }
}
function renderAgentConfig(form) {
  providerConfig = form
  configFields.replaceChildren()
  for (const field of form.schema.fields) {
    const group = document.createElement('label')
    group.className = 'field'
    const input = document.createElement(field.kind === 'select' || field.kind === 'boolean' ? 'select' : 'input')
    const value = form.snapshot.values[field.key]
    const effective = form.effective[field.key]
    const textFor = item => field.options?.find(option => option.value === item)?.label ?? String(item)
    const inherited = '沿用默认' + (effective !== undefined && value === undefined ? ' · ' + textFor(effective) : '')
    if (input.tagName === 'SELECT') {
      input.add(new Option(inherited, ''))
      const options = field.kind === 'boolean' ? [{ value: 'true', label: '开启' }, { value: 'false', label: '关闭' }] : field.options
      for (const option of options) input.add(new Option(option.label, option.value))
      if (field.kind === 'select') input.dataset.selected = value === undefined ? '' : String(value)
    } else if (field.kind === 'model') {
      input.placeholder = inherited
      input.maxLength = 200
      input.autocomplete = 'off'
    } else {
      input.type = 'number'
      input.min = field.min
      input.max = field.max
      input.placeholder = inherited
    }
    input.value = value === undefined ? '' : String(value)
    input.dataset.configField = field.key
    input.addEventListener('input', () => {
      if (field.kind === 'model') refreshModelChoices(form)
      configSave.disabled = !agentConfigPatch()
    })
    group.prepend(field.label, input)
    if (input.tagName === 'SELECT') {
      enhanceSelect(input)
    } else if (field.kind === 'model') {
      enhanceCombobox(input, () => [
        { value: '', label: inherited },
        ...(form.models || []).map(model => ({ value: model, label: model })),
      ])
    }
    if (field.hint) {
      const hint = document.createElement('small')
      hint.className = 'muted'
      hint.textContent = field.hint
      group.append(hint)
    }
    configFields.append(group)
  }
  refreshModelChoices(form)
  $('agentConfigHint').textContent = '修改在此节点新建的执行会话中生效。' + authLabels[form.authentication]
  configSave.disabled = true
}
function agentConfigPatch() {
  if (!providerConfig) return
  const set = {}, unset = []
  for (const field of providerConfig.schema.fields) {
    const input = configFields.querySelector('[data-config-field="' + field.key + '"]')
    const previous = providerConfig.snapshot.values[field.key]
    if (!input.validity.valid || input.selectedOptions?.[0]?.disabled) return
    if (input.value === '') {
      if (previous !== undefined) unset.push(field.key)
    } else {
      const value = field.kind === 'integer' ? input.valueAsNumber : field.kind === 'boolean' ? input.value === 'true' : input.value
      if (value !== previous) set[field.key] = value
    }
  }
  if (Object.keys(set).length || unset.length) return { set, unset }
}
async function loadAgentConfig(message = '') {
  const requestId = ++configRequest
  providerConfig = undefined
  configFields.replaceChildren()
  configSave.disabled = true
  configReload.disabled = true
  feedback(configFeedback, '正在读取节点配置…')
  try {
    const form = await fetchAgentConfig()
    if (requestId !== configRequest) return
    renderAgentConfig(form)
    feedback(configFeedback, message)
  } catch (error) {
    if (requestId === configRequest) feedback(configFeedback, error.message, true)
  } finally { if (requestId === configRequest) configReload.disabled = false }
}
function openAgentConfig(provider) {
  configProvider = provider
  $('agentConfigTitle').textContent = (provider.title || provider.id) + ' · 执行默认值'
  configDialog.showModal()
  void loadAgentConfig()
}
configDialog.addEventListener('close', () => { closeOpenDropdown(); configRequest++ })
$('closeAgentConfig').onclick = () => configDialog.close()
configReload.onclick = () => void loadAgentConfig()
configSave.onclick = async () => {
  const patch = agentConfigPatch()
  if (!patch) return
  const requestId = ++configRequest
  const { revision, schemaVersion } = providerConfig.snapshot
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  const operationId = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  configSave.disabled = configReload.disabled = true
  for (const element of configFields.querySelectorAll('input, select')) element.disabled = true
  syncAllSelects(configFields)
  feedback(configFeedback, '保存中…')
  try {
    const result = await fetchAgentConfig('PUT', { schemaVersion, baseRevision: revision, operationId, patch })
    if (requestId !== configRequest) return
    if (result.status !== 'applied') throw Error(result.error.message)
    await loadAgentConfig('已保存，新会话生效。')
  } catch (error) {
    if (requestId !== configRequest) return
    feedback(configFeedback, error.message, true)
    for (const element of configFields.querySelectorAll('input, select')) element.disabled = false
    syncAllSelects(configFields)
    configReload.disabled = false
  }
}
`
