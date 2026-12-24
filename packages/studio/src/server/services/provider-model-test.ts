import type { ProviderConfig, ProviderModelTestResult } from '../../shared/types.js'

export async function testProviderModel(
  provider: ProviderConfig,
  model: string,
  resolveKey: (envName: string) => string = () => '',
): Promise<ProviderModelTestResult> {
  const selectedModel = model.trim()
  if (!selectedModel || selectedModel.length > 200) throw new Error('请填写有效的模型 ID')
  const base = String(provider.baseURL ?? '').trim().replace(/\/+$/, '')
  let origin: URL
  try { origin = new URL(base) } catch { throw new Error('模型提供商 Base URL 无效') }
  if (!['http:', 'https:'].includes(origin.protocol)) throw new Error('模型提供商 Base URL 需要使用 HTTP 或 HTTPS')
  if (origin.username || origin.password) throw new Error('Base URL 不能包含用户名或密码')
  const token = provider.apiKeyEnv ? resolveKey(provider.apiKeyEnv) : ''
  const keySource = token ? 'env.local' : 'none'
  const api = provider.api || 'openai-completions'
  const endpointPath = api === 'openai-responses' ? 'responses' : api === 'anthropic-messages' ? 'messages' : 'chat/completions'
  if (!['openai-completions', 'openai-responses', 'anthropic-messages'].includes(api)) {
    throw new Error('暂不支持测试该模型 API 类型')
  }
  const endpoint = `${base}/${endpointPath}`
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' }
  const body = api === 'anthropic-messages'
    ? { model: selectedModel, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with MODEL_OK.' }] }
    : api === 'openai-responses'
      ? { model: selectedModel, input: 'Reply with MODEL_OK.', max_output_tokens: 16 }
      : { model: selectedModel, messages: [{ role: 'user', content: 'Reply with MODEL_OK.' }], max_tokens: 16, temperature: 0 }
  if (token) {
    if (api === 'anthropic-messages') {
      headers['x-api-key'] = token
      headers['anthropic-version'] = '2023-06-01'
    } else headers.authorization = `Bearer ${token}`
  }
  const started = Date.now()
  try {
    const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
    const durationMs = Date.now() - started
    if (response.ok) return { ok: true, model: selectedModel, durationMs, keySource, message: '模型已返回有效响应' }
    const message = response.status === 401 || response.status === 403
      ? '认证失败，请检查模型提供商密钥。'
      : response.status === 404 ? '模型或请求接口不存在，请检查模型 ID 和 Base URL。'
        : response.status === 429 ? '请求受到限流或额度限制。'
          : `模型服务返回 HTTP ${response.status}。`
    return { ok: false, model: selectedModel, durationMs, keySource, message }
  } catch (error) {
    const durationMs = Date.now() - started
    const timedOut = error instanceof Error && error.name === 'TimeoutError'
    return { ok: false, model: selectedModel, durationMs, keySource, message: timedOut ? '模型请求超时（15 秒）。' : '无法连接模型服务，请检查 Base URL、网络和代理。' }
  }
}
