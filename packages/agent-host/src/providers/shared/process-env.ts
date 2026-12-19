const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i
const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_USE_ENV_PROXY'] as const

/** Parent environment scrubbed of secret-shaped names and DSH_* variables while retaining proxy routing. */
export function scrubbedParentEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !SENSITIVE_ENV_PATTERN.test(key) && !key.toUpperCase().startsWith('DSH_')) {
      env[key] = value
    }
  }
  for (const name of PROXY_KEYS) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return env
}
