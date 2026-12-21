/**
 * Control-plane scoped Git credential resolver for remote `managed-scoped` AgentHosts.
 *
 * Strictly verifies that every credential lookup matches the Profile's configured
 * repository protocol, host, and exact repository path before issuing credentials.
 * Never logs or echoes credential values in error messages.
 */
import { spawn } from 'node:child_process'
import type { Deployment } from '../../deployment.ts'
import type { GitCredentialResult } from '@superagent-studio/contracts/remote-protocol'
import { REMOTE_ERROR_CODES } from '@superagent-studio/contracts/remote-protocol'
import { JsonRpcRemoteError } from '@superagent-studio/agent-host/remote/json-rpc-peer'
import { withoutDirectory, workerBin } from '../../infra/environment.ts'
import { sameName } from '../../infra/text.ts'
import { normalizeForgeBaseUrl } from '../../sources/repo/provider.ts'

export interface GitCredentialLookup {
  readonly protocol: string
  readonly host: string
  readonly path: string
}

export type GithubCredentialReader = (cli: string, env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<GitCredentialResult>

function credentialError(code: string, message: string, retryable = false): JsonRpcRemoteError {
  return new JsonRpcRemoteError({
    code: code === 'GIT_CREDENTIAL_UNAUTHORIZED' || code === 'GIT_CREDENTIAL_SCOPE_MISMATCH'
      ? REMOTE_ERROR_CODES.UNAUTHORIZED
      : REMOTE_ERROR_CODES.INTERNAL_ERROR,
    message,
    data: { code, message, phase: 'prepare', retryable },
  })
}

function cleanSingleLine(value: unknown, field: string): string {
  if (typeof value !== 'string') throw credentialError('GIT_CREDENTIAL_INVALID', `${field} must be a string`)
  const trimmed = value.trim()
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw credentialError('GIT_CREDENTIAL_INVALID', `${field} must be a non-empty single line`)
  }
  return trimmed
}

function normalizeLookupPath(raw: string): string {
  const value = cleanSingleLine(raw, 'path')
  if (/[?#\s\\]/.test(value)) {
    throw credentialError('GIT_CREDENTIAL_INVALID', 'Repository path contains unsupported characters')
  }
  const stripped = value.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  if (!stripped || stripped.split('/').some(part => !part || part === '.' || part === '..')) {
    throw credentialError('GIT_CREDENTIAL_INVALID', 'Repository path is invalid')
  }
  return stripped
}

function assertValidCredential(username: string, password: string): GitCredentialResult {
  if (!username || !password || /[\r\n\0]/.test(username) || /[\r\n\0]/.test(password)) {
    throw credentialError('GIT_CREDENTIAL_UNAVAILABLE', 'Configured Forge account returned unusable Git credentials')
  }
  return { username, password }
}

/** Parse standard Git credential protocol output (`key=value` lines). */
export function parseGitCredentialOutput(stdout: string): GitCredentialResult {
  let username = ''
  let password = ''
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    const key = line.slice(0, idx)
    const value = line.slice(idx + 1)
    if (key === 'username') username = value
    else if (key === 'password') password = value
  }
  return assertValidCredential(username, password)
}

/** Invoke the Profile's configured `gh` binary to obtain short-lived Git HTTPS credentials for github.com. */
export const readGithubGitCredential: GithubCredentialReader = (cli, env, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) {
    reject(credentialError('GIT_CREDENTIAL_ABORTED', 'Git credential request aborted', true))
    return
  }
  const child = spawn(cli, ['auth', 'git-credential', 'get'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdout = ''
  let settled = false
  const finish = (fn: () => void) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
    fn()
  }
  const onAbort = () => {
    try { child.kill() } catch { /* Best-effort kill */ }
    finish(() => reject(credentialError('GIT_CREDENTIAL_ABORTED', 'Git credential request aborted', true)))
  }
  const timer = setTimeout(() => {
    try { child.kill() } catch { /* Best-effort kill */ }
    finish(() => reject(credentialError('GIT_CREDENTIAL_TIMEOUT', 'GitHub credential helper timed out', true)))
  }, 10_000)
  timer.unref?.()
  signal.addEventListener('abort', onAbort, { once: true })

  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', chunk => {
    stdout += chunk
    if (stdout.length > 64 * 1024) {
      try { child.kill() } catch { /* Best-effort kill */ }
      finish(() => reject(credentialError('GIT_CREDENTIAL_UNAVAILABLE', 'GitHub credential helper output exceeded limit')))
    }
  })
  // Never echo stderr verbatim in case an external helper includes sensitive fragments.
  child.stderr?.resume()
  child.on('error', () => {
    finish(() => reject(credentialError('GIT_CREDENTIAL_UNAVAILABLE', 'Failed to invoke configured GitHub CLI for credentials')))
  })
  child.on('close', code => {
    finish(() => {
      if (code !== 0) {
        reject(credentialError('GIT_CREDENTIAL_UNAVAILABLE', `Configured GitHub CLI could not provide credentials (exit ${code ?? 'unknown'})`))
        return
      }
      try { resolve(parseGitCredentialOutput(stdout)) }
      catch (error) { reject(error) }
    })
  })
  try {
    child.stdin?.end('protocol=https\nhost=github.com\n\n')
  } catch {
    finish(() => reject(credentialError('GIT_CREDENTIAL_UNAVAILABLE', 'Failed to send request to GitHub CLI credential helper')))
  }
})

/** Resolve scoped Git HTTPS credentials for the Profile's single configured repository. */
export async function resolveDeploymentGitCredential(
  deployment: Pick<Deployment, 'stateDir' | 'provider' | 'repository' | 'github' | 'gitea'>,
  lookup: GitCredentialLookup,
  signal: AbortSignal,
  readGithub: GithubCredentialReader = readGithubGitCredential,
): Promise<GitCredentialResult> {
  const protocol = cleanSingleLine(lookup.protocol, 'protocol').toLowerCase()
  if (protocol !== 'http' && protocol !== 'https') {
    throw credentialError('GIT_CREDENTIAL_SCOPE_MISMATCH', 'Only http and https Git credentials are supported')
  }
  const host = cleanSingleLine(lookup.host, 'host').toLowerCase()
  if (/[\s/@?#]/.test(host)) {
    throw credentialError('GIT_CREDENTIAL_INVALID', 'Host contains unsupported characters')
  }
  const requestedPath = normalizeLookupPath(lookup.path)
  const configuredRepo = deployment.repository?.trim()
  if (!configuredRepo) {
    throw credentialError('GIT_CREDENTIAL_UNAVAILABLE', 'This Profile has no configured repository')
  }

  if (deployment.provider === 'gitea') {
    const gitea = deployment.gitea
    if (!gitea?.baseUrl || !gitea.login || !gitea.token) {
      throw credentialError('GIT_CREDENTIAL_UNAVAILABLE', 'This Profile has no configured Gitea credentials')
    }
    const site = new URL(normalizeForgeBaseUrl(gitea.baseUrl))
    const expectedProtocol = site.protocol.slice(0, -1).toLowerCase()
    const expectedHost = site.host.toLowerCase()
    const subpath = site.pathname.replace(/^\/+|\/+$/g, '')
    if (protocol !== expectedProtocol || host !== expectedHost) {
      throw credentialError('GIT_CREDENTIAL_SCOPE_MISMATCH', 'Requested Git host does not match this Profile Gitea instance')
    }
    let repoPart = requestedPath
    if (subpath) {
      if (!requestedPath.startsWith(`${subpath}/`)) {
        throw credentialError('GIT_CREDENTIAL_SCOPE_MISMATCH', 'Requested Git path does not match this Profile Gitea subpath')
      }
      repoPart = requestedPath.slice(subpath.length + 1)
    }
    if (!sameName(repoPart, configuredRepo)) {
      throw credentialError('GIT_CREDENTIAL_SCOPE_MISMATCH', 'Requested repository does not match this Profile repository')
    }
    return assertValidCredential(gitea.login, gitea.token)
  }

  if (protocol !== 'https' || host !== 'github.com') {
    throw credentialError('GIT_CREDENTIAL_SCOPE_MISMATCH', 'Requested Git host does not match github.com')
  }
  if (!sameName(requestedPath, configuredRepo)) {
    throw credentialError('GIT_CREDENTIAL_SCOPE_MISMATCH', 'Requested repository does not match this Profile repository')
  }
  const cli = deployment.github?.cli?.trim()
  if (!cli) {
    throw credentialError('GIT_CREDENTIAL_UNAVAILABLE', 'This Profile has no configured GitHub CLI')
  }
  const cleanPath = deployment.stateDir
    ? withoutDirectory(process.env.PATH ?? '', workerBin(deployment.stateDir))
    : (process.env.PATH ?? '')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: cleanPath,
    GH_PROMPT_DISABLED: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
  }
  return readGithub(cli, env, signal)
}
