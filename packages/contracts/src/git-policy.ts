/** Policy for Git operations performed by a remote AgentHost. */
export type GitCredentialMode = 'managed-scoped' | 'host-native' | 'unavailable'

export interface NodeGitPolicy {
  readonly mode: GitCredentialMode
  /** Exact normalized repository URLs (or local paths) allowed on this node. */
  readonly allowedOrigins?: readonly string[]
  /** The only branch namespace a worker is allowed to publish into. */
  readonly allowedRefPrefix: string
  readonly lfs: 'required' | 'optional' | 'disabled'
}

export const DEFAULT_NODE_GIT_POLICY: NodeGitPolicy = Object.freeze({
  mode: 'host-native',
  allowedRefPrefix: 'refs/heads/ticket/',
  lfs: 'optional',
})

const modes = new Set<GitCredentialMode>(['managed-scoped', 'host-native', 'unavailable'])
const lfsModes = new Set<NodeGitPolicy['lfs']>(['required', 'optional', 'disabled'])

function policyError(message: string): never {
  throw new Error('REMOTE_GIT_POLICY_INVALID: ' + message)
}

/** Normalize an HTTP(S), file URL, or local path without retaining credentials. */
export function normalizeGitOrigin(origin: string): string {
  if (typeof origin !== 'string' || !origin.trim()) policyError('origin must be a non-empty string')
  const value = origin.trim()
  if (/\s/.test(value)) policyError('origin must not contain whitespace')
  if (/[?#]/.test(value)) policyError('origin must not contain a query or fragment')

  if (/^https?:\/\//i.test(value) || /^file:\/\//i.test(value)) {
    let url: URL
    try { url = new URL(value) } catch { policyError('origin must be a valid URL') }
    if (url.username || url.password) policyError('origin must not contain credentials')
    url.pathname = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '') || '/'
    url.search = ''
    url.hash = ''
    return url.href.replace(/\/$/, '')
  }

  // cloneUrl() supports local Windows and POSIX paths for local repository deployments.
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\\\')) {
    const normalized = value.replaceAll('\\', '/').replace(/[\\/]+$/, '').replace(/\.git$/i, '')
    return /^[A-Za-z]:/.test(value) || value.startsWith('\\\\') ? normalized.toLowerCase() : normalized
  }
  policyError('origin must use http(s), file://, or an absolute local path')
}

/** Return a complete policy, applying only the documented defaults. */
export function resolveNodeGitPolicy(input?: Partial<NodeGitPolicy> | null): NodeGitPolicy {
  if (input === null || input === undefined) return DEFAULT_NODE_GIT_POLICY
  if (typeof input !== 'object' || Array.isArray(input)) policyError('policy must be a JSON object')

  const mode = input.mode ?? DEFAULT_NODE_GIT_POLICY.mode
  if (typeof mode !== 'string' || !modes.has(mode as GitCredentialMode)) policyError('unsupported credential mode: ' + String(mode))

  const allowedRefPrefix = input.allowedRefPrefix ?? DEFAULT_NODE_GIT_POLICY.allowedRefPrefix
  if (typeof allowedRefPrefix !== 'string' || !/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(allowedRefPrefix)
    || allowedRefPrefix.includes('..') || allowedRefPrefix.includes('//')
    || allowedRefPrefix.split('/').some(part => part.startsWith('.') || part.endsWith('.lock') || part.endsWith('.'))) {
    policyError('allowedRefPrefix must be a safe refs/heads/ prefix')
  }

  const lfs = input.lfs ?? DEFAULT_NODE_GIT_POLICY.lfs
  if (typeof lfs !== 'string' || !lfsModes.has(lfs as NodeGitPolicy['lfs'])) policyError('unsupported lfs mode: ' + String(lfs))

  let allowedOrigins: readonly string[] | undefined
  if (input.allowedOrigins !== undefined) {
    if (!Array.isArray(input.allowedOrigins)) policyError('allowedOrigins must be an array')
    const normalized = input.allowedOrigins.map(origin => normalizeGitOrigin(origin))
    if (new Set(normalized).size !== normalized.length) policyError('allowedOrigins must not contain duplicates')
    allowedOrigins = Object.freeze(normalized)
  }

  return Object.freeze({
    mode: mode as GitCredentialMode,
    ...(allowedOrigins ? { allowedOrigins } : {}),
    allowedRefPrefix,
    lfs: lfs as NodeGitPolicy['lfs'],
  })
}

export function isAllowedGitOrigin(policy: NodeGitPolicy, origin: string): boolean {
  let normalized: string
  try { normalized = normalizeGitOrigin(origin) } catch { return false }
  if (policy.allowedOrigins === undefined) return true
  return policy.allowedOrigins.includes(normalized)
}

export function isAllowedGitRef(policy: NodeGitPolicy, ref: string): boolean {
  const prefix = policy.allowedRefPrefix
  return typeof ref === 'string' && (prefix.endsWith('/') ? ref.startsWith(prefix) : ref === prefix || ref.startsWith(prefix + '/'))
}

