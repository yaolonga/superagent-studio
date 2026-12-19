/** Gitea REST API v1 client used by the `gitea` ForgeProvider strategy. */
import { normalizeForgeBaseUrl } from '../provider.ts'

export type FetchLike = typeof fetch
/** Maximum duration of one Gitea request. Callers may still cancel sooner with `signal`. */
export const GITEA_TIMEOUT_MS = 30_000

/** Preserves the HTTP status so pollers can distinguish permanently gone objects from retryable reads. */
export class GiteaApiError extends Error {
  constructor(readonly status: number, path: string, detail: string) {
    super(`Gitea API ${status} ${path}: ${detail.slice(0, 300)}`)
  }
}

export interface GiteaUser {
  id: number
  login: string
  username?: string
  email?: string
  full_name?: string
}

export interface GiteaRepo {
  full_name: string
  default_branch?: string
  html_url?: string
  permissions?: { push?: boolean; pull?: boolean; admin?: boolean }
}

export interface GiteaComment {
  id: number
  body?: string
  created_at: string
  updated_at?: string
  html_url?: string
  issue_url?: string
  pull_request_url?: string
  user?: GiteaUser
}

export interface GiteaIssue {
  id: number
  number: number
  title: string
  body?: string
  state: 'open' | 'closed' | string
  html_url?: string
  created_at: string
  updated_at: string
  user?: GiteaUser
  pull_request?: { merged?: boolean; merged_at?: string | null } | null
}

export interface GiteaPull {
  id: number
  number: number
  title: string
  body?: string
  state: 'open' | 'closed' | string
  merged?: boolean
  merged_at?: string | null
  html_url?: string
  created_at: string
  updated_at: string
  user?: GiteaUser
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null }
  base?: { sha?: string; ref?: string; repo?: { full_name?: string } | null }
}

export interface GiteaPullInput {
  head: string
  base: string
  title: string
  body?: string
}

export interface GiteaStatus {
  id: number
  context: string
  status: 'pending' | 'success' | 'error' | 'failure' | 'warning' | string
  description?: string
  target_url?: string
  created_at?: string
}

export interface GiteaNotification {
  id: number
  unread: boolean
  updated_at: string
  subject?: {
    title?: string
    url?: string
    latest_comment_url?: string
    type?: string
  }
  repository?: { full_name?: string }
}

async function giteaResponse(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<{ res: Response; requestSignal: AbortSignal }> {
  const origin = normalizeForgeBaseUrl(baseUrl)
  if (!origin) throw new Error('Gitea baseUrl is not configured')
  const url = `${origin}/api/v1${path.startsWith('/') ? path : `/${path}`}`
  const headers = new Headers(init.headers)
  headers.set('Authorization', `token ${token}`)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(GITEA_TIMEOUT_MS)]) : AbortSignal.timeout(GITEA_TIMEOUT_MS)
  requestSignal.throwIfAborted()
  const res = await fetchImpl(url, { ...init, headers, redirect: 'error', signal: requestSignal })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    requestSignal.throwIfAborted()
    throw new GiteaApiError(res.status, path, token ? detail.split(token).join('[redacted]') : detail)
  }
  return { res, requestSignal }
}

async function giteaRequest<T>(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<T> {
  const { res, requestSignal } = await giteaResponse(baseUrl, token, path, init, fetchImpl, signal)
  const body = await res.json() as T
  requestSignal.throwIfAborted()
  return body
}

export const getGiteaUser = (baseUrl: string, token: string, fetchImpl: FetchLike = fetch, signal?: AbortSignal): Promise<GiteaUser> =>
  giteaRequest<GiteaUser>(baseUrl, token, '/user', {}, fetchImpl, signal)

export const getGiteaRepo = (
  baseUrl: string,
  token: string,
  repository: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaRepo> => giteaRequest<GiteaRepo>(baseUrl, token, `/repos/${repository}`, {}, fetchImpl, signal)

async function paginateGitea<T>(
  baseUrl: string,
  token: string,
  path: string,
  params: Record<string, string | undefined>,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<T[]> {
  const all: T[] = []
  const limit = 50
  for (let page = 1; ; page++) {
    const qs = new URLSearchParams({ limit: String(limit), page: String(page) })
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, v)
    signal?.throwIfAborted()
    const batch = await giteaRequest<T[]>(baseUrl, token, `${path}?${qs.toString()}`, {}, fetchImpl, signal)
    all.push(...batch)
    if (batch.length < limit) break
  }
  return all
}

export const listGiteaNotifications = (
  baseUrl: string,
  token: string,
  since: string | undefined,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaNotification[]> =>
  paginateGitea<GiteaNotification>(baseUrl, token, '/notifications', { all: 'true', since }, fetchImpl, signal)

export const listGiteaIssues = (
  baseUrl: string,
  token: string,
  repository: string,
  since: string | undefined,
  type?: 'issues' | 'pulls',
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaIssue[]> =>
  paginateGitea<GiteaIssue>(baseUrl, token, `/repos/${repository}/issues`, { state: 'all', since, type }, fetchImpl, signal)

export const listGiteaRepoComments = (
  baseUrl: string,
  token: string,
  repository: string,
  since: string | undefined,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaComment[]> =>
  paginateGitea<GiteaComment>(baseUrl, token, `/repos/${repository}/issues/comments`, { since }, fetchImpl, signal)

export const getGiteaBranchHead = (
  baseUrl: string,
  token: string,
  repository: string,
  branch: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<{ commit?: { id?: string } }> =>
  giteaRequest<{ commit?: { id?: string } }>(baseUrl, token, `/repos/${repository}/branches/${encodeURIComponent(branch)}`, {}, fetchImpl, signal)

export interface GiteaContentEntry {
  name: string
  type: 'file' | 'dir' | string
  content?: string
  encoding?: string
}

export const getGiteaContents = (
  baseUrl: string,
  token: string,
  repository: string,
  filePath: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaContentEntry | GiteaContentEntry[]> =>
  giteaRequest<GiteaContentEntry | GiteaContentEntry[]>(
    baseUrl,
    token,
    `/repos/${repository}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}`,
    {},
    fetchImpl, signal,
  )

export const getGiteaIssue = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaIssue> => giteaRequest<GiteaIssue>(baseUrl, token, `/repos/${repository}/issues/${number}`, {}, fetchImpl, signal)

export const listGiteaIssueComments = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaComment[]> =>
  paginateGitea<GiteaComment>(baseUrl, token, `/repos/${repository}/issues/${number}/comments`, {}, fetchImpl, signal)

export const createGiteaIssueComment = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  body: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaComment> =>
  giteaRequest<GiteaComment>(baseUrl, token, `/repos/${repository}/issues/${number}/comments`, {
    method: 'POST',
    body: JSON.stringify({ body }),
  }, fetchImpl, signal)

export const getGiteaPull = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaPull> => giteaRequest<GiteaPull>(baseUrl, token, `/repos/${repository}/pulls/${number}`, {}, fetchImpl, signal)

/** Lists pull requests for provider-neutral create/adopt logic. */
export const listGiteaPulls = (
  baseUrl: string,
  token: string,
  repository: string,
  state: 'open' | 'closed' | 'all' = 'open',
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaPull[]> =>
  paginateGitea<GiteaPull>(baseUrl, token, `/repos/${repository}/pulls`, { state }, fetchImpl, signal)

/** Creates a pull request. The stable Gitea REST input has no portable draft field. */
export const createGiteaPull = (
  baseUrl: string,
  token: string,
  repository: string,
  input: GiteaPullInput,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaPull> =>
  giteaRequest<GiteaPull>(baseUrl, token, `/repos/${repository}/pulls`, {
    method: 'POST',
    body: JSON.stringify({ head: input.head, base: input.base, title: input.title, body: input.body ?? '' }),
  }, fetchImpl, signal)

/** Editing metadata is deliberately separate from merge, close, and base-branch changes. */
export const updateGiteaPull = (
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  input: { title?: string; body?: string },
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaPull> =>
  giteaRequest<GiteaPull>(baseUrl, token, `/repos/${repository}/pulls/${number}`, {
    method: 'PATCH',
    body: JSON.stringify({ ...(input.title !== undefined ? { title: input.title } : {}), ...(input.body !== undefined ? { body: input.body } : {}) }),
  }, fetchImpl, signal)

export const getGiteaBranch = getGiteaBranchHead
export const postGiteaIssueComment = createGiteaIssueComment

/** Raw PR diff. Enforce the same transfer ceiling as the GitHub CLI, even without Content-Length. */
export async function getGiteaPullDiff(
  baseUrl: string,
  token: string,
  repository: string,
  number: number,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<string> {
  const { res, requestSignal } = await giteaResponse(baseUrl, token, `/repos/${repository}/pulls/${number}.diff`, {}, fetchImpl, signal)
  if (!res.body) throw new Error('Missing Gitea PR diff')
  const reader = res.body.getReader(), chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      requestSignal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > 16 * 1024 * 1024) throw new Error('Gitea PR diff exceeded the transfer limit')
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => {}) }
  return Buffer.concat(chunks).toString('utf8')
}

export const listGiteaCommitStatuses = (
  baseUrl: string,
  token: string,
  repository: string,
  sha: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<GiteaStatus[]> =>
  paginateGitea<GiteaStatus>(baseUrl, token, `/repos/${repository}/commits/${sha}/statuses`, {}, fetchImpl, signal)
