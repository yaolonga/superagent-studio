/**
 * Loopback-only per-Attempt Git Credential Broker for `managed-scoped` AgentHosts.
 *
 * - Writes zero secrets to disk: each Attempt receives an isolated `gitconfig` pointing
 *   to a cross-platform Node.js credential helper and an in-memory ephemeral lease.
 * - Verifies lease ownership, live Attempt state, repository origin exact match, and
 *   `NodeGitPolicy.allowedOrigins` before requesting credentials from the owning Profile's
 *   control plane over its authenticated JSON-RPC bridge.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { AttemptRef, RepositoryIdentity } from '@superagent-studio/contracts/hosted'
import type { GitCredentialResult } from '@superagent-studio/contracts/remote-protocol'
import { isAllowedGitOrigin, normalizeGitOrigin, type NodeGitPolicy } from '@superagent-studio/contracts/git-policy'
import { canonicalDigest } from '@superagent-studio/contracts/canonical-digest'

export const GIT_BROKER_ENDPOINT_VAR = 'DSH_GIT_BROKER_ENDPOINT'
export const GIT_BROKER_LEASE_VAR = 'DSH_GIT_BROKER_LEASE'

export interface GitBrokerCredentialRequest {
  readonly ref: AttemptRef
  readonly protocol: string
  readonly host: string
  readonly path: string
}

export interface RemoteGitCredentialBrokerConfig {
  readonly stateDir: string
  readonly gitPolicy: NodeGitPolicy
  readonly isAttemptActive: (ref: AttemptRef) => boolean
  readonly requestCredential: (request: GitBrokerCredentialRequest, signal: AbortSignal) => Promise<GitCredentialResult>
  readonly nodeExecPath?: string
}

interface ActiveLease {
  readonly ref: AttemptRef
  readonly lease: string
  readonly leaseBuffer: Buffer
  readonly configPath: string
  readonly expectedOrigin: string
  readonly isHttp: boolean
}

const HELPER_SOURCE = `// Written by dsh-agent-host for managed-scoped Git credentials.
import { request } from 'node:http'

if (process.argv[2] !== 'get') process.exit(0)
const endpoint = process.env.${GIT_BROKER_ENDPOINT_VAR}
const lease = process.env.${GIT_BROKER_LEASE_VAR}
if (!endpoint || !lease) process.exit(0)

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const text = Buffer.concat(chunks).toString('utf8')
let protocol = '', host = '', path = ''
for (const line of text.split(/\\r?\\n/)) {
  if (!line) break
  const idx = line.indexOf('=')
  if (idx <= 0) continue
  const key = line.slice(0, idx)
  const val = line.slice(idx + 1)
  if (key === 'protocol') protocol = val
  else if (key === 'host') host = val
  else if (key === 'path') path = val
}
if (!protocol || !host || !path) process.exit(0)

const url = new URL(endpoint)
const payload = JSON.stringify({ protocol, host, path })
await new Promise(resolve => {
  const req = request({
    hostname: url.hostname,
    port: url.port,
    path: url.pathname,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
      authorization: 'Bearer ' + lease,
    },
    timeout: 15000,
  }, res => {
    const bodyChunks = []
    res.on('data', chunk => bodyChunks.push(chunk))
    res.on('end', () => {
      const raw = Buffer.concat(bodyChunks).toString('utf8')
      if (res.statusCode === 200) {
        try {
          const data = JSON.parse(raw)
          if (data && typeof data.username === 'string' && typeof data.password === 'string' && data.username && data.password) {
            process.stdout.write('username=' + data.username + '\\npassword=' + data.password + '\\n')
          }
        } catch {}
      } else if (raw) {
        try {
          const err = JSON.parse(raw)
          if (err && typeof err.error === 'string') process.stderr.write('[dsh-git-broker] ' + err.error + '\\n')
        } catch {}
      }
      resolve()
    })
  })
  req.on('timeout', () => { req.destroy(); resolve() })
  req.on('error', () => resolve())
  req.end(payload)
})
`

function posixPath(value: string): string {
  return process.platform === 'win32' ? value.replaceAll('\\', '/') : value
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function gitQuote(value: string): string {
  return `"${value.replace(/[\\"]/g, char => `\\${char}`)}"`
}

export function cloneUrlForRepository(repo: RepositoryIdentity): string {
  if (/^(?:file:\/\/|\/|[A-Za-z]:[\\/])/.test(repo.site)) {
    const base = repo.site.replace(/[\\/]+$/, '')
    return repo.repository ? `${base}/${repo.repository.replace(/^\/+/, '')}` : base
  }
  const base = /^https?:\/\//.test(repo.site) ? repo.site : `https://${repo.site}`
  return `${base.replace(/\/+$/, '')}/${repo.repository.replace(/^\/+/, '')}.git`
}

function normalizeHelperPath(rawPath: string, allowLfs: boolean): string | undefined {
  const trimmed = rawPath.trim()
  if (!trimmed || /[\r\n\0?#\s\\]/.test(trimmed)) return undefined
  let cleaned = trimmed.replace(/^\/+|\/+$/g, '')
  if (allowLfs) {
    const lfsMatch = /^(.*?)(?:\.git)?\/info\/lfs(?:\/[A-Za-z0-9_./-]+)?$/i.exec(cleaned)
    if (lfsMatch && lfsMatch[1]) cleaned = lfsMatch[1]
  }
  cleaned = cleaned.replace(/\.git$/i, '')
  if (!cleaned || cleaned.split('/').some(part => !part || part === '.' || part === '..')) return undefined
  return cleaned
}

async function readJsonBody(req: IncomingMessage, maxBytes = 8192): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) throw new Error('Request body too large')
    chunks.push(buf)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function writeAtomic(file: string, text: string, mode = 0o600): void {
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temporary, text, { mode })
  renameSync(temporary, file)
}

export class RemoteGitCredentialBroker {
  private readonly brokerDir: string
  private readonly attemptsDir: string
  private readonly helperPath: string
  private readonly nodeExecPath: string
  private readonly leasesByAttempt = new Map<string, ActiveLease>()
  private readonly leasesByToken = new Map<string, ActiveLease>()
  private server?: Server
  private endpointUrl?: string
  private closed = false

  constructor(private readonly config: RemoteGitCredentialBrokerConfig) {
    this.brokerDir = join(config.stateDir, 'git-broker')
    this.attemptsDir = join(this.brokerDir, 'attempts')
    this.helperPath = join(this.brokerDir, 'git-credential-scoped.mjs')
    this.nodeExecPath = config.nodeExecPath ?? process.execPath
  }

  get endpoint(): string {
    if (!this.endpointUrl) throw new Error('RemoteGitCredentialBroker is not started')
    return this.endpointUrl
  }

  async start(): Promise<void> {
    if (this.server) return
    if (this.closed) throw new Error('RemoteGitCredentialBroker has been closed')
    mkdirSync(this.attemptsDir, { recursive: true, mode: 0o700 })
    writeAtomic(this.helperPath, HELPER_SOURCE, 0o644)

    const server = createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address() as AddressInfo | null
    if (!address || typeof address === 'string') {
      server.close()
      throw new Error('Failed to determine RemoteGitCredentialBroker loopback port')
    }
    this.server = server
    this.endpointUrl = `http://127.0.0.1:${address.port}/credential`
  }

  issueLease(ref: AttemptRef, repository: RepositoryIdentity): Record<string, string | undefined> {
    if (this.closed || !this.endpointUrl) {
      throw new Error('REMOTE_GIT_MANAGED_CREDENTIALS_UNAVAILABLE: Git credential broker is not running')
    }
    const rawOrigin = cloneUrlForRepository(repository)
    if (!isAllowedGitOrigin(this.config.gitPolicy, rawOrigin)) {
      throw new Error('REMOTE_GIT_ORIGIN_FORBIDDEN: repository origin is not allowed by this AgentHost policy')
    }
    const expectedOrigin = normalizeGitOrigin(rawOrigin)
    const isHttp = /^https?:\/\//i.test(expectedOrigin)

    // Replace any prior lease for this attempt before issuing a new one.
    this.revokeAttempt(ref.attemptId)

    const leaseToken = randomBytes(32).toString('hex')
    const fileId = canonicalDigest([ref.scope.controllerId, ref.scope.profileId, ref.attemptId]).slice(0, 32)
    const configPath = join(this.attemptsDir, `${fileId}.gitconfig`)

    const helperCmd = `!${shellQuote(posixPath(this.nodeExecPath))} ${shellQuote(posixPath(this.helperPath))}`
    const lines = [
      '# Written by dsh-agent-host for managed-scoped Git isolation; contains no secrets.',
      '[core]',
      '\taskPass =',
      '[credential]',
      '\thelper =',
      `\thelper = ${gitQuote(helperCmd)}`,
    ]
    if (isHttp) {
      const parsed = new URL(expectedOrigin)
      const siteOrigin = parsed.origin
      const rewriteBase = `${parsed.origin}${parsed.pathname.replace(/\/[^/]+\/[^/]+$/, '')}`.replace(/\/+$/, '')
      lines.push(
        `[credential ${gitQuote(siteOrigin)}]`,
        '\tuseHttpPath = true',
        `[url ${gitQuote(`${rewriteBase}/`)}]`,
        `\tinsteadOf = git@${parsed.host}:`,
        `\tinsteadOf = ssh://git@${parsed.host}/`,
      )
    }
    writeAtomic(configPath, `${lines.join('\n')}\n`, 0o600)

    const active: ActiveLease = {
      ref,
      lease: leaseToken,
      leaseBuffer: Buffer.from(leaseToken, 'utf8'),
      configPath,
      expectedOrigin,
      isHttp,
    }
    this.leasesByAttempt.set(ref.attemptId, active)
    this.leasesByToken.set(leaseToken, active)

    return this.envForLease(active)
  }

  environmentForAttempt(attemptId: string): Record<string, string | undefined> {
    const active = this.leasesByAttempt.get(attemptId)
    return active ? this.envForLease(active) : {}
  }

  revokeAttempt(attemptId: string): void {
    const active = this.leasesByAttempt.get(attemptId)
    if (!active) return
    this.leasesByAttempt.delete(attemptId)
    this.leasesByToken.delete(active.lease)
    try { rmSync(active.configPath, { force: true }) } catch { /* Best-effort cleanup */ }
  }

  async close(): Promise<void> {
    this.closed = true
    for (const attemptId of [...this.leasesByAttempt.keys()]) {
      this.revokeAttempt(attemptId)
    }
    const server = this.server
    this.server = undefined
    this.endpointUrl = undefined
    if (!server) return
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }

  private envForLease(active: ActiveLease): Record<string, string | undefined> {
    return {
      GIT_CONFIG_GLOBAL: active.configPath,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ASKPASS: '',
      SSH_ASKPASS: undefined,
      GIT_TERMINAL_PROMPT: '0',
      ...(process.platform === 'win32' ? { GCM_INTERACTIVE: 'never' } : {}),
      [GIT_BROKER_ENDPOINT_VAR]: this.endpointUrl,
      [GIT_BROKER_LEASE_VAR]: active.lease,
    }
  }

  private findLease(header: string | undefined): ActiveLease | undefined {
    if (!header || !header.startsWith('Bearer ')) return undefined
    const token = header.slice(7)
    if (!/^[a-f0-9]{64}$/.test(token)) return undefined
    const candidate = this.leasesByToken.get(token)
    if (!candidate) return undefined
    const provided = Buffer.from(token, 'utf8')
    if (provided.length !== candidate.leaseBuffer.length || !timingSafeEqual(provided, candidate.leaseBuffer)) {
      return undefined
    }
    return candidate
  }

  private async handleHttp(req: IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
    const send = (status: number, body: Record<string, unknown>) => {
      if (res.writableEnded) return
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(body))
    }
    if (this.closed) {
      send(503, { error: 'Git credential broker stopped' })
      return
    }
    const remote = req.socket.remoteAddress ?? ''
    if (remote !== '127.0.0.1' && remote !== '::ffff:127.0.0.1' && remote !== '::1') {
      send(403, { error: 'Loopback access only' })
      return
    }
    if (req.method !== 'POST' || req.url !== '/credential') {
      send(404, { error: 'Not found' })
      return
    }
    const lease = this.findLease(req.headers.authorization)
    if (!lease) {
      send(401, { error: 'Invalid or revoked Git credential lease' })
      return
    }
    if (!this.config.isAttemptActive(lease.ref)) {
      this.revokeAttempt(lease.ref.attemptId)
      send(401, { error: 'Attempt is no longer active' })
      return
    }
    if (!lease.isHttp) {
      send(403, { error: 'Credentials are only available for HTTP(S) repositories' })
      return
    }

    let body: { protocol?: unknown; host?: unknown; path?: unknown }
    try {
      body = (await readJsonBody(req)) as { protocol?: unknown; host?: unknown; path?: unknown }
    } catch {
      send(400, { error: 'Invalid credential lookup payload' })
      return
    }

    const protocol = typeof body.protocol === 'string' ? body.protocol.trim().toLowerCase() : ''
    const host = typeof body.host === 'string' ? body.host.trim().toLowerCase() : ''
    const normalizedPath = typeof body.path === 'string'
      ? normalizeHelperPath(body.path, this.config.gitPolicy.lfs !== 'disabled')
      : undefined
    if ((protocol !== 'http' && protocol !== 'https') || !host || /[\s/@?#\r\n\0]/.test(host) || !normalizedPath) {
      send(400, { error: 'Invalid Git credential scope parameters' })
      return
    }

    const requestedOrigin = normalizeGitOrigin(`${protocol}://${host}/${normalizedPath}`)
    if (!isAllowedGitOrigin(this.config.gitPolicy, requestedOrigin)) {
      send(403, { error: 'Repository origin is not allowed by node Git policy' })
      return
    }
    if (requestedOrigin.toLowerCase() !== lease.expectedOrigin.toLowerCase()) {
      send(403, { error: 'Requested repository does not match Attempt scope' })
      return
    }

    const controller = new AbortController()
    const onClose = () => controller.abort()
    req.once('close', onClose)
    try {
      const credential = await this.config.requestCredential({
        ref: lease.ref,
        protocol,
        host,
        path: normalizedPath,
      }, controller.signal)
      if (!this.leasesByAttempt.has(lease.ref.attemptId) || !this.config.isAttemptActive(lease.ref)) {
        send(401, { error: 'Attempt ended before credential delivery' })
        return
      }
      if (!credential.username || !credential.password || /[\r\n\0]/.test(credential.username) || /[\r\n\0]/.test(credential.password)) {
        send(502, { error: 'Control plane returned unusable credentials' })
        return
      }
      send(200, { username: credential.username, password: credential.password })
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'executionError' in error
        ? (error as { executionError?: { code?: string } }).executionError?.code
        : undefined
      send(403, { error: code ? `Credential broker denied (${code})` : 'Control plane denied Git credential request' })
    } finally {
      req.off('close', onClose)
    }
  }
}
