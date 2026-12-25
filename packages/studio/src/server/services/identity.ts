import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { posix } from 'node:path'
import type {
  DeviceFlowState,
  DingtalkIdentitySummary,
  FeishuChat,
  FeishuChatsResponse,
  FeishuIdentitySummary,
  FeishuProbeResponse,
  GithubIdentitySummary,
  IdentityResponse,
} from '../../shared/types.js'
import type { RepositoryProvider } from '../../shared/repositories.js'
import { listDir, management, readOverlay, readProject } from '../infra/dsh-client.js'
import { isPortListening, PATHS, proxyEnv, RUNTIME_BASE_ENV, run, runWithInput } from '../infra/exec.js'
import {
  RUNTIME_HOME,
  rtChmod,
  rtExecSync,
  rtExists,
  rtReadBuffer,
  rtReadJson,
  rtReadText,
  rtRemoveFileSync,
  rtSpawn,
  rtWriteBuffer,
  rtWriteText,
} from '../infra/runtime.js'
import { applySecretPatch } from '../../shared/repositories.js'
import { normalizeRepositoryRef, requireRepositoryStrategy } from './repositories/registry.js'
import type { RepositoryTransport } from './repositories/types.js'

const LARK_CONFIG_DIR = posix.join(RUNTIME_HOME, '.lark-cli-dsh-superagent')
const GITHUB_IDENTITIES_FILE = posix.join(PATHS.dataDir, 'github-identities.json')
const FEISHU_IDENTITIES_FILE = posix.join(PATHS.dataDir, 'feishu-identities.json')
const DINGTALK_FILE = posix.join(PATHS.dataDir, 'dingtalk.json')
const DINGTALK_CHATS_FILE = posix.join(PATHS.dataDir, 'dingtalk-chats.json')
const DINGTALK_USERS_FILE = posix.join(PATHS.dataDir, 'dingtalk-users.json')
const REPOSITORY_IDENTITIES_FILE = posix.join(PATHS.dataDir, 'repository-identities.json')
const DEVICE_FLOW_TTL_MS = 15 * 60_000

interface StoredNamedIdentity {
  id: string
  label: string
}

function sanitizeIdentityId(raw: string | null | undefined): string {
  const clean = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return clean || 'default'
}

function resolveOrCreateIdentityId(
  identityRef: string | null | undefined,
  label: string | null | undefined,
  existingIds: Iterable<string>,
): string {
  const rawRef = String(identityRef ?? '').trim()
  if (rawRef) return sanitizeIdentityId(rawRef)
  const taken = new Set(existingIds)
  taken.add('default')
  const baseSlug = sanitizeIdentityId(label)
  const prefix = baseSlug && baseSlug !== 'default' ? baseSlug : 'bot'
  if (!taken.has(prefix)) return prefix
  for (let i = 2; i < 1000; i++) {
    const candidate = `${prefix.slice(0, 26)}-${i}`
    if (!taken.has(candidate)) return candidate
  }
  return `${prefix.slice(0, 22)}-${randomBytes(3).toString('hex')}`
}

function readNamedIndex(file: string): StoredNamedIdentity[] {
  const data = rtReadJson<unknown>(file)
  if (!Array.isArray(data)) return []
  return data.filter((item): item is StoredNamedIdentity =>
    Boolean(item && typeof item === 'object' && typeof (item as any).id === 'string' && (item as any).id),
  )
}

function upsertNamedIndex(file: string, id: string, label?: string): void {
  if (id === 'default') return
  const list = readNamedIndex(file)
  const existing = list.find((item) => item.id === id)
  const nextLabel = String(label ?? '').trim() || existing?.label || id
  const next = [...list.filter((item) => item.id !== id), { id, label: nextLabel }]
  rtWriteText(file, `${JSON.stringify(next, null, 2)}\n`)
}

function removeFromNamedIndex(file: string, id: string): void {
  const list = readNamedIndex(file).filter((item) => item.id !== id)
  rtWriteText(file, `${JSON.stringify(list, null, 2)}\n`)
}

function resolveGithubTarget(identityRef?: string | null, label?: string) {
  const id = sanitizeIdentityId(identityRef)
  if (id === 'default') {
    return {
      id: 'default',
      label: '默认 GitHub 机器人',
      configDir: posix.join(PATHS.state, 'gh-agent-config'),
      cliPath: posix.join(PATHS.bin, 'gh-agent'),
      isDefault: true,
    }
  }
  const existing = readNamedIndex(GITHUB_IDENTITIES_FILE).find((item) => item.id === id)
  return {
    id,
    label: String(label ?? '').trim() || existing?.label || id,
    configDir: posix.join(PATHS.configDir, 'gh-identities', id),
    cliPath: posix.join(PATHS.bin, `gh-agent-${id}`),
    isDefault: false,
  }
}

function ensureGithubWrapper(target: ReturnType<typeof resolveGithubTarget>): void {
  if (target.isDefault) return
  if (!rtExists(posix.join(PATHS.gh, 'bin', 'gh'))) throw new Error('gh 未安装')
  const script = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN',
    `export GH_CONFIG_DIR="${target.configDir}"`,
    `exec "${PATHS.gh}/bin/gh" "$@"`,
    '',
  ].join('\n')
  if (!rtExists(target.cliPath) || rtReadText(target.cliPath) !== script) {
    rtWriteText(target.cliPath, script, 0o755)
  }
}

export function resolveGithubCli(identityRef?: string | null): string {
  const target = resolveGithubTarget(identityRef)
  if (!target.isDefault) ensureGithubWrapper(target)
  return target.cliPath
}

function resolveFeishuTarget(identityRef?: string | null, label?: string) {
  const id = sanitizeIdentityId(identityRef)
  if (id === 'default') {
    return {
      id: 'default',
      label: '默认飞书机器人',
      configDir: LARK_CONFIG_DIR,
      cliPath: posix.join(PATHS.bin, 'lark-bot'),
      isDefault: true,
    }
  }
  const existing = readNamedIndex(FEISHU_IDENTITIES_FILE).find((item) => item.id === id)
  return {
    id,
    label: String(label ?? '').trim() || existing?.label || id,
    configDir: posix.join(RUNTIME_HOME, `.lark-cli-dsh-superagent-${id}`),
    cliPath: posix.join(PATHS.bin, `lark-bot-${id}`),
    isDefault: false,
  }
}

function ensureFeishuWrapper(target: ReturnType<typeof resolveFeishuTarget>): void {
  if (target.isDefault) return
  if (!rtExists(posix.join(PATHS.lark, 'bin', 'lark-cli'))) throw new Error('lark-cli 未安装')
  const script = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `export PATH="${PATHS.node}/bin:${PATHS.lark}/bin:$PATH"`,
    `export LARKSUITE_CLI_CONFIG_DIR="${target.configDir}"`,
    `exec "${PATHS.lark}/bin/lark-cli" "$@"`,
    '',
  ].join('\n')
  if (!rtExists(target.cliPath) || rtReadText(target.cliPath) !== script) {
    rtWriteText(target.cliPath, script, 0o755)
  }
}

export function resolveFeishuCli(identityRef?: string | null): string {
  const target = resolveFeishuTarget(identityRef)
  if (!target.isDefault) ensureFeishuWrapper(target)
  return target.cliPath
}

let identityCache: { at: number; value: IdentityResponse | null } = { at: 0, value: null }

export function invalidateIdentity(): void {
  identityCache = { at: 0, value: null }
}

export async function identity(options: { fresh?: boolean } = {}): Promise<IdentityResponse> {
  if (!options.fresh && identityCache.value && Date.now() - identityCache.at < 30_000) {
    return identityCache.value
  }
  const value = await collectIdentity()
  identityCache = { at: Date.now(), value }
  return value
}

export function identitySummary(): IdentityResponse {
  if (identityCache.value) return identityCache.value

  const ghTargets = [
    resolveGithubTarget('default'),
    ...readNamedIndex(GITHUB_IDENTITIES_FILE).map((item) => resolveGithubTarget(item.id, item.label)),
  ]
  const githubList: GithubIdentitySummary[] = ghTargets.map((target) => {
    const hostsFile = posix.join(target.configDir, 'hosts.yml')
    const hostsText = rtExists(hostsFile) ? rtReadText(hostsFile).trim() : ''
    const loggedIn = hostsText.length > 0
    const login = loggedIn ? (/^\s*user:\s*([^\s#]+)/m.exec(hostsText)?.[1] ?? null) : null
    return {
      id: target.id,
      label: target.label,
      loggedIn,
      login,
      cliPath: target.cliPath,
      isDefault: target.isDefault,
    }
  })

  const fsTargets = [
    resolveFeishuTarget('default'),
    ...readNamedIndex(FEISHU_IDENTITIES_FILE).map((item) => resolveFeishuTarget(item.id, item.label)),
  ]
  const feishuList: FeishuIdentitySummary[] = fsTargets.map((target) => {
    const larkFile = posix.join(target.configDir, 'config.json')
    let appId: string | null = null
    let configured = false
    let strictMode: string | null = null
    if (rtExists(larkFile)) {
      try {
        const config = JSON.parse(rtReadText(larkFile))
        appId = config.apps?.[0]?.appId ?? null
        configured = Boolean(appId)
        strictMode = config.strictMode ?? null
      } catch {
        /* ignore unreadable config */
      }
    }
    return {
      id: target.id,
      label: target.label,
      configured,
      appId,
      botReady: configured,
      strictMode,
      cliPath: target.cliPath,
      isDefault: target.isDefault,
    }
  })

  const dingtalkList: DingtalkIdentitySummary[] = readDingtalkIdentities().map((item) => ({
    id: item.id,
    label: item.label,
    configured: Boolean(item.clientId && item.clientSecret),
    clientId: item.clientId,
    isDefault: item.id === 'default',
  }))

  const defGh = githubList[0]
  const defFs = feishuList[0]
  const defDt = dingtalkList.find((d) => d.id === 'default') ?? dingtalkList[0]

  return {
    github: { loggedIn: Boolean(defGh?.loggedIn), login: defGh?.login ?? null, detail: '' },
    feishu: {
      configured: Boolean(defFs?.configured),
      appId: defFs?.appId ?? null,
      botReady: Boolean(defFs?.configured),
      strictMode: defFs?.strictMode ?? null,
      detail: '',
    },
    dingtalk: {
      configured: Boolean(defDt?.configured),
      clientId: defDt?.clientId ?? null,
    },
    githubList,
    feishuList,
    dingtalkList,
    repositories: listRepositoryIdentitySummaries(),
  }
}

async function collectSingleGithub(
  target: ReturnType<typeof resolveGithubTarget>,
): Promise<GithubIdentitySummary & { detail: string }> {
  const ghRes = rtExists(target.cliPath)
    ? await run(target.cliPath, ['auth', 'status'], 30_000, proxyEnv())
    : null
  let detail = ''
  let loggedIn = false
  let login: string | null = null
  if (ghRes) {
    detail = (ghRes.stdout || ghRes.stderr).slice(0, 600)
    const account = /account (\S+)/.exec(detail)?.[1]
    loggedIn = ghRes.ok && Boolean(account)
    login = account ?? null
  }
  return {
    id: target.id,
    label: target.label,
    loggedIn,
    login,
    cliPath: target.cliPath,
    isDefault: target.isDefault,
    detail,
  }
}

async function collectSingleFeishu(
  target: ReturnType<typeof resolveFeishuTarget>,
): Promise<FeishuIdentitySummary & { detail: string }> {
  const larkFile = posix.join(target.configDir, 'config.json')
  let appId: string | null = null
  let configured = false
  let strictMode: string | null = null
  let botReady = false
  let detail = ''
  if (rtExists(larkFile)) {
    try {
      const config = JSON.parse(rtReadText(larkFile))
      appId = config.apps?.[0]?.appId ?? null
      configured = Boolean(appId)
      strictMode = config.strictMode ?? null
    } catch {
      /* unreadable config */
    }
  }
  const fsRes =
    rtExists(target.cliPath) && configured ? await run(target.cliPath, ['auth', 'status'], 45_000) : null
  if (fsRes) {
    const text = fsRes.stdout || fsRes.stderr
    detail = text.slice(0, 800)
    botReady = /"bot"\s*:\s*\{[^}]*"status"\s*:\s*"ready"/.test(text) || /bot[^\n]*ready/i.test(text)
  }
  return {
    id: target.id,
    label: target.label,
    configured,
    appId,
    botReady,
    strictMode,
    cliPath: target.cliPath,
    isDefault: target.isDefault,
    detail,
  }
}

async function collectIdentity(): Promise<IdentityResponse> {
  const ghTargets = [
    resolveGithubTarget('default'),
    ...readNamedIndex(GITHUB_IDENTITIES_FILE).map((item) => resolveGithubTarget(item.id, item.label)),
  ]
  const fsTargets = [
    resolveFeishuTarget('default'),
    ...readNamedIndex(FEISHU_IDENTITIES_FILE).map((item) => resolveFeishuTarget(item.id, item.label)),
  ]
  const [ghResults, fsResults] = await Promise.all([
    Promise.all(ghTargets.map(collectSingleGithub)),
    Promise.all(fsTargets.map(collectSingleFeishu)),
  ])
  const defGh = ghResults[0]
  const defFs = fsResults[0]
  const dingtalkList: DingtalkIdentitySummary[] = readDingtalkIdentities().map((item) => ({
    id: item.id,
    label: item.label,
    configured: Boolean(item.clientId && item.clientSecret),
    clientId: item.clientId,
    isDefault: item.id === 'default',
  }))
  const defDt = dingtalkList.find((d) => d.id === 'default') ?? dingtalkList[0]
  return {
    github: { loggedIn: defGh.loggedIn, login: defGh.login, detail: defGh.detail },
    feishu: {
      configured: defFs.configured,
      appId: defFs.appId,
      botReady: defFs.botReady,
      strictMode: defFs.strictMode,
      detail: defFs.detail,
    },
    dingtalk: {
      configured: Boolean(defDt?.configured),
      clientId: defDt?.clientId ?? null,
    },
    githubList: ghResults.map(({ detail: _d, ...rest }) => rest),
    feishuList: fsResults.map(({ detail: _d, ...rest }) => rest),
    dingtalkList,
    repositories: listRepositoryIdentitySummaries(),
  }
}

interface StoredRepositoryIdentity {
  id: string
  provider: RepositoryProvider
  baseUrl: string
  login: string | null
  token: string
}

function readRepositoryIdentities(): StoredRepositoryIdentity[] {
  if (rtExists(REPOSITORY_IDENTITIES_FILE)) rtChmod(REPOSITORY_IDENTITIES_FILE, 0o600)
  const data = rtReadJson<unknown>(REPOSITORY_IDENTITIES_FILE)
  return Array.isArray(data)
    ? data.filter((item): item is StoredRepositoryIdentity =>
        Boolean(
          item &&
            typeof item === 'object' &&
            (item as any).id &&
            (item as any).provider &&
            (item as any).baseUrl &&
            typeof (item as any).token === 'string',
        ),
      )
    : []
}

function writeRepositoryIdentities(items: StoredRepositoryIdentity[]): void {
  rtWriteText(REPOSITORY_IDENTITIES_FILE, `${JSON.stringify(items, null, 2)}\n`, 0o600)
}

function listRepositoryIdentitySummaries() {
  return readRepositoryIdentities().map((item) => ({
    provider: item.provider,
    id: item.id,
    baseUrl: item.baseUrl,
    login: item.login,
    configured: Boolean(item.token),
  }))
}

async function syncGiteaIdentityToProfiles(
  identity: StoredRepositoryIdentity,
): Promise<{ synced: string[]; unsynced: string[] }> {
  const synced: string[] = []
  const unsynced: string[] = []
  for (const entry of listDir(PATHS.projects).filter((item) => item.isDirectory())) {
    const project = readProject(entry.name)
    if (project.repository?.provider !== 'gitea' || project.repository.identityRef !== identity.id) continue
    const overlay = readOverlay(entry.name)
    if (!overlay.port || !isPortListening(overlay.port)) {
      unsynced.push(entry.name)
      continue
    }
    try {
      const client = await management(overlay.port)
      if (!client) {
        unsynced.push(entry.name)
        continue
      }
      const view = await client.get('settings')
      const source = (view.sources ?? []).find((item: any) => item.id === 'github')
      if (!source?.value?.config) {
        unsynced.push(entry.name)
        continue
      }
      const value = JSON.parse(JSON.stringify(source.value))
      value.config.token = identity.token
      const response = await fetch(`${client.base}/orchestrator/api/settings/source:github`, {
        method: 'PUT',
        headers: {
          'x-orchestrator-request': '1',
          origin: client.base,
          cookie: client.cookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ value, revision: source.revision }),
        signal: AbortSignal.timeout(15_000),
      })
      if (response.ok) synced.push(entry.name)
      else unsynced.push(entry.name)
    } catch {
      unsynced.push(entry.name)
    }
  }
  return { synced, unsynced }
}

export function getRepositoryIdentityToken(identityRef: string | null | undefined): string | null {
  if (!identityRef) return null
  return readRepositoryIdentities().find((item) => item.id === identityRef)?.token ?? null
}

export function resolveRepositoryIdentity(
  provider: RepositoryProvider,
  baseUrl: string,
  identityRef?: string | null,
): StoredRepositoryIdentity | null {
  const items = readRepositoryIdentities()
  if (identityRef) return items.find((item) => item.id === identityRef && item.provider === provider) ?? null
  return items.find((item) => item.provider === provider && item.baseUrl === baseUrl) ?? null
}

export async function checkRepositoryAccess(input: {
  provider: string
  baseUrl?: string | null
  repo: string
  token?: string | null
  identityRef?: string | null
}) {
  const ref = normalizeRepositoryRef(input)
  const strategy = requireRepositoryStrategy(ref.provider)
  if (
    ref.provider === 'github' &&
    ref.baseUrl === 'https://github.com' &&
    !String(input.token ?? '').trim()
  ) {
    const target = resolveGithubTarget(ref.identityRef)
    const [checked, account] = await Promise.all([
      checkGithubTarget(ref.repo, target),
      collectSingleGithub(target),
    ])
    return {
      ...ref,
      ok: checked.ok,
      user: account.login,
      repository: ref.repo,
      canPush: checked.push,
      detail: checked.detail,
    }
  }
  const token =
    String(input.token ?? '').trim() ||
    resolveRepositoryIdentity(ref.provider, ref.baseUrl, ref.identityRef)?.token ||
    getRepositoryIdentityToken(ref.identityRef)
  if (!token)
    return {
      ok: false,
      provider: ref.provider,
      baseUrl: ref.baseUrl,
      repo: ref.repo,
      canPush: false,
      detail: '未配置代码库凭据',
    }
  const transport: RepositoryTransport = async (url, init) => {
    const response = await fetch(url, { headers: init.headers, signal: AbortSignal.timeout(15_000) })
    return { status: response.status, json: await response.json().catch(() => ({})) }
  }
  return { ...ref, ...(await strategy.checkAccess(ref, token, transport)) }
}

export async function saveGiteaIdentity(input: {
  baseUrl?: string | null
  token?: string | null
  clear?: boolean
  id?: string | null
}) {
  const ref = normalizeRepositoryRef({ provider: 'gitea', baseUrl: input.baseUrl, repo: 'owner/repo' })
  const current = readRepositoryIdentities()
  const baseId = `${ref.provider}:${ref.baseUrl}`
  let id = String(input.id ?? '').trim()
  if (!id) {
    if (input.clear === true || !current.some((item) => item.id === baseId)) {
      id = baseId
    } else {
      let n = 2
      while (current.some((item) => item.id === `${baseId}#${n}`)) n += 1
      id = `${baseId}#${n}`
    }
  }
  const previous = current.find((item) => item.id === id)
  const token = applySecretPatch(previous?.token, { value: input.token, clear: input.clear })
  if (!token) {
    if (input.clear === true) writeRepositoryIdentities(current.filter((item) => item.id !== id))
    invalidateIdentity()
    const rotation =
      input.clear === true && previous
        ? await syncGiteaIdentityToProfiles({ ...previous, token: '' })
        : { synced: [], unsynced: [] }
    return {
      ok: true,
      id,
      provider: 'gitea' as const,
      baseUrl: ref.baseUrl,
      configured: false,
      login: null,
      ...rotation,
    }
  }
  const strategy = requireRepositoryStrategy('gitea')
  const userResponse = await fetch(strategy.userApiUrl(ref.baseUrl), {
    headers: strategy.authHeaders(token),
    signal: AbortSignal.timeout(15_000),
  })
  const userBody = await userResponse.json().catch(() => ({}))
  if (!userResponse.ok) throw new Error(`Gitea 凭据校验失败，已保留旧配置：HTTP ${userResponse.status}`)
  const login = String((userBody as any)?.login ?? (userBody as any)?.username ?? '').trim() || null
  const next: StoredRepositoryIdentity = {
    id,
    provider: 'gitea',
    baseUrl: ref.baseUrl,
    login,
    token,
  }
  writeRepositoryIdentities([...current.filter((item) => item.id !== id), next])
  invalidateIdentity()
  const rotation = await syncGiteaIdentityToProfiles(next)
  return {
    ok: true,
    id,
    provider: 'gitea' as const,
    baseUrl: ref.baseUrl,
    configured: true,
    login: next.login,
    ...rotation,
  }
}

export async function saveGithubToken(token: string, identityRef?: string | null, label?: string) {
  const value = String(token ?? '').trim()
  if (!value) throw new Error('token 为空')
  const targetId = resolveOrCreateIdentityId(
    identityRef,
    label,
    readNamedIndex(GITHUB_IDENTITIES_FILE).map((i) => i.id),
  )
  const target = resolveGithubTarget(targetId, label)
  ensureGithubWrapper(target)
  if (!rtExists(target.cliPath)) throw new Error('gh-agent 未安装')
  const login = await runWithInput(
    target.cliPath,
    ['auth', 'login', '--with-token'],
    `${value}\n`,
    60_000,
    proxyEnv(),
  )
  if (!login.ok) throw new Error((login.stderr || login.stdout).slice(0, 400) || 'gh 登录失败')
  if (!target.isDefault) upsertNamedIndex(GITHUB_IDENTITIES_FILE, target.id, target.label)
  const status = await run(target.cliPath, ['auth', 'status'], 30_000, proxyEnv())
  invalidateIdentity()
  return { id: target.id, ok: status.ok, detail: (status.stdout || status.stderr).slice(0, 600) }
}

export async function deleteGithubIdentity(identityRef: string) {
  const id = sanitizeIdentityId(identityRef)
  if (id === 'default') throw new Error('默认 GitHub 身份不能删除，可重新登录覆盖')
  removeFromNamedIndex(GITHUB_IDENTITIES_FILE, id)
  invalidateIdentity()
  return { deleted: id }
}

export async function checkGithubRepo(repo: string, identityRef?: string | null) {
  return checkGithubTarget(repo, resolveGithubTarget(identityRef))
}

async function checkGithubTarget(repo: string, target: ReturnType<typeof resolveGithubTarget>) {
  const clean = String(repo ?? '').trim()
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(clean)) {
    return { ok: false, push: false, repo: clean, detail: '仓库要写成 owner/name' }
  }
  if (!rtExists(target.cliPath)) return { ok: false, push: false, repo: clean, detail: 'gh-agent 未安装' }
  const result = await run(
    target.cliPath,
    ['api', `repos/${clean}`, '--jq', '.permissions.push'],
    20_000,
    proxyEnv(),
  )
  const push = result.ok && result.stdout === 'true'
  const detail = push
    ? '机器人具备该仓库的写权限'
    : result.ok
      ? '机器人没有写权限（push=false），请先在 GitHub 邀请机器人为协作者并接受邀请'
      : (result.stderr || result.stdout || '无法访问该仓库').split('\n')[0].slice(0, 180)
  return { ok: push, push, repo: clean, detail }
}

export async function saveFeishuApp(
  appId: string,
  appSecret: string,
  brand = 'feishu',
  identityRef?: string | null,
  label?: string,
) {
  const id = String(appId ?? '').trim()
  const secret = String(appSecret ?? '').trim()
  if (!/^cli_[A-Za-z0-9]+$/.test(id)) throw new Error('App ID 应以 cli_ 开头')
  const targetId = resolveOrCreateIdentityId(
    identityRef,
    label,
    readNamedIndex(FEISHU_IDENTITIES_FILE).map((i) => i.id),
  )
  const target = resolveFeishuTarget(targetId, label)
  const larkFile = posix.join(target.configDir, 'config.json')
  if (!secret) {
    let existingAppId: string | null = null
    if (identityRef && rtExists(larkFile)) {
      try {
        const cfg = JSON.parse(rtReadText(larkFile))
        existingAppId = cfg.apps?.[0]?.appId ?? null
      } catch {
        /* ignore */
      }
    }
    if (!existingAppId) {
      throw new Error('新增或首次配置飞书机器人时必须填写 App Secret')
    }
    if (existingAppId !== id) {
      throw new Error('更换 App ID 时必须同时填写新的 App Secret')
    }
    const nextLabel = String(label ?? '').trim()
    if (target.isDefault) {
      if (nextLabel && nextLabel !== target.label) {
        throw new Error('默认飞书机器人名称固定，如需自定义名称请新增飞书机器人')
      }
      invalidateIdentity()
      return { id: target.id, ok: true, labelOnly: true, detail: '凭证未修改' }
    }
    upsertNamedIndex(FEISHU_IDENTITIES_FILE, target.id, nextLabel || target.label)
    invalidateIdentity()
    return { id: target.id, ok: true, labelOnly: true, detail: '已更新身份名称，凭证未修改' }
  }
  ensureFeishuWrapper(target)
  const larkBot = target.cliPath
  if (!rtExists(larkBot)) throw new Error('lark-bot 未安装')

  const host = brand === 'lark' ? 'open.larksuite.com' : 'open.feishu.cn'
  try {
    const check = await fetch(`https://${host}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: id, app_secret: secret }),
      signal: AbortSignal.timeout(15_000),
    })
    const payload = (await check.json().catch(() => null)) as any
    if (payload && typeof payload.code === 'number' && payload.code !== 0) {
      throw new Error(`飞书凭证校验失败（${payload.code}）：${payload.msg ?? 'App ID 或 App Secret 无效'}`)
    }
  } catch (error: any) {
    if (error?.message?.startsWith('飞书凭证校验失败')) throw error
  }

  if (rtExists(larkFile)) {
    try {
      rtWriteBuffer(`${larkFile}.bak`, rtReadBuffer(larkFile), 0o600)
    } catch {
      /* ignore */
    }
  }
  const secretDir = posix.join(RUNTIME_HOME, '.local', 'share', 'lark-cli')
  const secretBackup = new Map<string, Buffer>()
  if (rtExists(secretDir)) {
    for (const entry of listDir(secretDir)) {
      if (entry.isFile() && entry.name.startsWith('appsecret_') && entry.name.endsWith('.enc')) {
        try {
          secretBackup.set(entry.name, rtReadBuffer(posix.join(secretDir, entry.name)))
        } catch {
          /* ignore */
        }
      }
    }
  }

  const init = await runWithInput(
    larkBot,
    [
      'config',
      'init',
      '--app-id',
      id,
      '--app-secret-stdin',
      '--brand',
      brand === 'lark' ? 'lark' : 'feishu',
      '--force-init',
    ],
    `${secret}\n`,
    120_000,
  )
  if (!init.ok) {
    try {
      if (rtExists(`${larkFile}.bak`)) rtWriteBuffer(larkFile, rtReadBuffer(`${larkFile}.bak`), 0o600)
      for (const [file, data] of secretBackup) {
        rtWriteBuffer(posix.join(secretDir, file), data, 0o600)
      }
      const bogus = `appsecret_${id}.enc`
      if (!secretBackup.has(bogus) && rtExists(posix.join(secretDir, bogus))) {
        rtRemoveFileSync(posix.join(secretDir, bogus))
      }
    } catch {
      /* best effort */
    }
    throw new Error((init.stderr || init.stdout).slice(0, 600) || 'lark-cli config init 失败（已回滚）')
  }

  await run(larkBot, ['config', 'strict-mode', 'bot'], 30_000)
  if (!target.isDefault) upsertNamedIndex(FEISHU_IDENTITIES_FILE, target.id, target.label)
  const status = await run(larkBot, ['auth', 'status'], 60_000)
  const text = status.stdout || status.stderr
  const ready = /"bot"\s*:\s*\{[^}]*"status"\s*:\s*"ready"/.test(text) || /bot[^\n]*ready/i.test(text)
  invalidateIdentity()
  return { id: target.id, ok: ready, detail: text.slice(0, 900) }
}

export async function deleteFeishuIdentity(identityRef: string) {
  const id = sanitizeIdentityId(identityRef)
  if (id === 'default') throw new Error('默认飞书身份不能删除，可重新配置覆盖')
  removeFromNamedIndex(FEISHU_IDENTITIES_FILE, id)
  invalidateIdentity()
  return { deleted: id }
}

interface StoredDingtalkIdentity {
  id: string
  label: string
  clientId: string
  clientSecret: string
}

export function readDingtalkIdentities(): StoredDingtalkIdentity[] {
  if (rtExists(DINGTALK_FILE)) rtChmod(DINGTALK_FILE, 0o600)
  const data = rtReadJson<unknown>(DINGTALK_FILE)
  if (Array.isArray(data)) {
    return data
      .filter((item): item is Record<string, any> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        id: sanitizeIdentityId(item.id),
        label: String(item.label ?? '').trim() || sanitizeIdentityId(item.id),
        clientId: String(item.clientId ?? '').trim(),
        clientSecret: String(item.clientSecret ?? '').trim(),
      }))
      .filter((item) => item.clientId && item.clientSecret)
  }
  if (data && typeof data === 'object') {
    const clientId = String((data as any).clientId ?? '').trim()
    const clientSecret = String((data as any).clientSecret ?? '').trim()
    if (clientId && clientSecret) {
      return [{ id: 'default', label: '默认钉钉机器人', clientId, clientSecret }]
    }
  }
  return []
}

export function readDingtalkIdentity(identityRef?: string | null): StoredDingtalkIdentity | null {
  const list = readDingtalkIdentities()
  if (!list.length) return null
  const id = identityRef ? sanitizeIdentityId(identityRef) : null
  if (id) return list.find((item) => item.id === id) ?? null
  return list.find((item) => item.id === 'default') ?? list[0]
}

async function syncDingtalkCredentialsToProfiles(
  targetId: string,
  clientId: string,
  clientSecret: string,
): Promise<{ synced: string[]; unsynced: string[] }> {
  const synced: string[] = []
  const unsynced: string[] = []
  const names = listDir(PATHS.projects)
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
  for (const name of names) {
    const overlay = readOverlay(name)
    const project = readProject(name)
    if (!overlay.dingtalk && !project.dingtalk) continue
    const ref = sanitizeIdentityId(project.dingtalk?.identityRef)
    if (ref !== targetId) continue
    if (!overlay.port || !isPortListening(overlay.port)) {
      unsynced.push(name)
      continue
    }
    try {
      const client = await management(overlay.port)
      if (!client) {
        unsynced.push(name)
        continue
      }
      const view = await client.get('settings')
      const entry = (view.sources ?? []).find((s: any) => s.id === 'dingtalk')
      if (!entry?.value) {
        unsynced.push(name)
        continue
      }
      const nextValue = JSON.parse(JSON.stringify(entry.value))
      nextValue.config = { ...(nextValue.config ?? {}), clientId, clientSecret }
      const response = await fetch(`${client.base}/orchestrator/api/settings/source:dingtalk`, {
        method: 'PUT',
        headers: {
          'x-orchestrator-request': '1',
          origin: client.base,
          cookie: client.cookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ value: nextValue, revision: entry.revision }),
        signal: AbortSignal.timeout(15_000),
      })
      if (response.ok) synced.push(name)
      else unsynced.push(name)
    } catch {
      unsynced.push(name)
    }
  }
  return { synced, unsynced }
}

export async function saveDingtalkApp(
  clientId: string,
  clientSecret: string,
  identityRef?: string | null,
  label?: string,
) {
  const list = readDingtalkIdentities()
  const targetId = resolveOrCreateIdentityId(
    identityRef,
    label,
    list.map((i) => i.id),
  )
  const id = String(clientId ?? '').trim()
  const existing = list.find((item) => item.id === targetId)
  const secret = String(clientSecret ?? '').trim() || existing?.clientSecret || ''
  if (!id) throw new Error('Client ID（AppKey）为空')
  if (!secret) throw new Error('Client Secret（AppSecret）为空（已有配置可留空不改）')
  const check = await verifyDingtalkCredentials(id, secret)
  if (!check.ok) {
    throw new Error(`钉钉凭证校验失败，已保留原配置：${check.detail}`)
  }
  const nextLabel =
    String(label ?? '').trim() || existing?.label || (targetId === 'default' ? '默认钉钉机器人' : targetId)
  const nextList = [
    ...list.filter((item) => item.id !== targetId),
    { id: targetId, label: nextLabel, clientId: id, clientSecret: secret },
  ]
  rtWriteText(DINGTALK_FILE, `${JSON.stringify(nextList, null, 2)}\n`, 0o600)
  invalidateIdentity()
  const rotation = await syncDingtalkCredentialsToProfiles(targetId, id, secret)
  return { saved: true, ok: true, id: targetId, clientId: id, detail: check.detail, ...rotation }
}

export async function deleteDingtalkIdentity(identityRef: string) {
  const id = sanitizeIdentityId(identityRef)
  if (id === 'default') throw new Error('默认钉钉身份不能删除，可重新保存覆盖')
  const next = readDingtalkIdentities().filter((item) => item.id !== id)
  rtWriteText(DINGTALK_FILE, `${JSON.stringify(next, null, 2)}\n`, 0o600)
  invalidateIdentity()
  return { deleted: id }
}

async function verifyDingtalkCredentials(
  clientId: string,
  clientSecret: string,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const response = await fetch('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
      signal: AbortSignal.timeout(12_000),
    })
    const body = (await response.json().catch(() => ({}))) as any
    if (response.ok && body.accessToken) {
      return { ok: true, detail: `凭证有效（已获取 accessToken，有效期 ${body.expireIn ?? '?'} 秒）` }
    }
    return {
      ok: false,
      detail: body.message || body.errmsg || `HTTP ${response.status}`,
    }
  } catch (error: any) {
    return { ok: false, detail: `无法连接钉钉 API：${String(error?.message ?? error)}` }
  }
}

export async function probeDingtalk(
  identityRef?: string | null,
): Promise<{ ok: boolean; clientId: string | null; detail: string }> {
  const dt = readDingtalkIdentity(identityRef)
  if (!dt?.clientId || !dt?.clientSecret) {
    return { ok: false, clientId: dt?.clientId ?? null, detail: '尚未配置钉钉 Client ID / Client Secret' }
  }
  const check = await verifyDingtalkCredentials(dt.clientId, dt.clientSecret)
  return { ok: check.ok, clientId: dt.clientId, detail: check.detail }
}

function readSavedDingtalkChats(): Record<string, string> {
  return rtReadJson<Record<string, string>>(DINGTALK_CHATS_FILE) ?? {}
}

function saveDiscoveredDingtalkChat(chatId: string, name: string): void {
  const current = readSavedDingtalkChats()
  if (current[chatId] === name) return
  rtWriteText(DINGTALK_CHATS_FILE, `${JSON.stringify({ ...current, [chatId]: name }, null, 2)}\n`)
}

function readSavedDingtalkUsers(): Record<string, string> {
  return rtReadJson<Record<string, string>>(DINGTALK_USERS_FILE) ?? {}
}

function saveDiscoveredDingtalkUser(id: string, name: string): void {
  const current = readSavedDingtalkUsers()
  if (current[id] === name) return
  rtWriteText(DINGTALK_USERS_FILE, `${JSON.stringify({ ...current, [id]: name }, null, 2)}\n`)
}

export async function discoverDingtalkChat(
  timeoutMs = 45_000,
  identityRef?: string | null,
): Promise<{ ok: boolean; chat?: FeishuChat; user?: { id: string; name: string }; error?: string }> {
  const dt = readDingtalkIdentity(identityRef)
  if (!dt?.clientId || !dt?.clientSecret) {
    throw new Error('请先在「机器人身份」页配置钉钉应用的 Client ID 和 Client Secret')
  }
  const openRes = await fetch('https://api.dingtalk.com/v1.0/gateway/connections/open', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      clientId: dt.clientId,
      clientSecret: dt.clientSecret,
      subscriptions: [{ type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' }],
    }),
    signal: AbortSignal.timeout(15_000),
  })
  const openBody = (await openRes.json().catch(() => ({}))) as {
    endpoint?: string
    ticket?: string
    message?: string
  }
  if (!openRes.ok || !openBody.endpoint || !openBody.ticket) {
    throw new Error(openBody.message || `打开钉钉 Stream 失败（HTTP ${openRes.status}）`)
  }

  const endpoint = openBody.endpoint
  const ticket = openBody.ticket

  return await new Promise((resolve) => {
    const ws = new WebSocket(`${endpoint}?ticket=${encodeURIComponent(ticket)}`)
    let settled = false
    const finish = (result: {
      ok: boolean
      chat?: FeishuChat
      user?: { id: string; name: string }
      error?: string
    }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      resolve(result)
    }
    const timer = setTimeout(() => {
      finish({ ok: false, error: '等待超时：45 秒内未收到钉钉群 @ 消息' })
    }, timeoutMs)

    ws.addEventListener('message', (event) => {
      try {
        const frame = JSON.parse(String(event.data)) as {
          type?: string
          headers?: { topic?: string; messageId?: string }
          data?: string
        }
        if (frame.headers?.messageId) {
          ws.send(
            JSON.stringify({
              code: 200,
              headers: frame.headers,
              message: 'OK',
              data: frame.type === 'SYSTEM' ? (frame.data ?? '') : JSON.stringify({ status: 'SUCCESS' }),
            }),
          )
        }
        if (frame.type === 'CALLBACK' && frame.headers?.topic === '/v1.0/im/bot/messages/get' && frame.data) {
          const msg = JSON.parse(frame.data) as {
            conversationId?: string
            conversationType?: string
            conversationTitle?: string
            senderStaffId?: string
            senderId?: string
            senderNick?: string
          }
          const userId = String(msg.senderStaffId || msg.senderId || '').trim()
          const userName = String(msg.senderNick || userId).trim()
          if (userId) saveDiscoveredDingtalkUser(userId, userName)
          if (msg.conversationId && msg.conversationType === '2') {
            const name = String(msg.conversationTitle || msg.conversationId)
            saveDiscoveredDingtalkChat(msg.conversationId, name)
            finish({
              ok: true,
              chat: { chatId: msg.conversationId, name, members: null },
              ...(userId ? { user: { id: userId, name: userName } } : {}),
            })
          }
        }
      } catch {
        /* ignore malformed frame */
      }
    })
    ws.addEventListener('error', () => {
      finish({ ok: false, error: '钉钉 Stream 连接异常中断' })
    })
  })
}

export async function listDingtalkChats(): Promise<FeishuChatsResponse> {
  const names = listDir(PATHS.projects)
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
  const seen = new Map<string, string>(Object.entries(readSavedDingtalkChats()))
  await Promise.all(
    names.map(async (name) => {
      const overlay = readOverlay(name)
      if (!overlay.port) return
      try {
        const client = await management(overlay.port)
        if (!client) return
        const view = await client.get('settings')
        const entry = (view.sources ?? []).find((s: any) => s.id === 'dingtalk')
        if (!entry) return
        const labels = (entry.labels ?? {}) as Record<string, string>
        for (const [chatId, title] of Object.entries(labels)) {
          if (chatId && !seen.has(chatId)) seen.set(chatId, String(title || chatId))
        }
        const configured = (entry.value?.config?.chats ?? []) as { chatId?: string; name?: string }[]
        for (const c of configured) {
          if (c.chatId && !seen.has(c.chatId)) seen.set(c.chatId, String(c.name || c.chatId))
        }
      } catch {
        /* ignore unreachable or stopped profiles */
      }
    }),
  )
  const chats = [...seen.entries()].map(([chatId, name]) => ({
    chatId,
    name,
    members: null,
  }))
  return {
    ok: true,
    chats,
    ...(chats.length ? {} : { error: '暂无已记录的钉钉群，可点右侧「监听 @」并在群里 @机器人 自动获取' }),
  }
}

export async function listDingtalkUsers(): Promise<{ ok: boolean; users: { id: string; name: string }[] }> {
  const names = listDir(PATHS.projects)
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
  const seen = new Map<string, string>(Object.entries(readSavedDingtalkUsers()))
  await Promise.all(
    names.map(async (name) => {
      const overlay = readOverlay(name)
      if (!overlay.port) return
      try {
        const client = await management(overlay.port)
        if (!client) return
        const view = await client.get('settings')
        const allowed = ((view.blocks ?? {}).policy?.value?.sources?.dingtalk?.allowed ?? []) as {
          id?: string
          name?: string
        }[]
        for (const u of allowed) {
          if (u.id && !seen.has(u.id)) seen.set(u.id, String(u.name || u.id))
        }
      } catch {
        /* ignore unreachable or stopped profiles */
      }
    }),
  )
  return {
    ok: true,
    users: [...seen.entries()].map(([id, name]) => ({ id, name })),
  }
}

/* ---------- device flows ---------- */

interface ActiveFlow {
  id: string
  kind?: 'feishu'
  child: ChildProcess
  output: string
  status: 'starting' | 'pending' | 'done' | 'error'
  code: string | null
  url: string | null
  detail?: string
  exitCode?: number
  startedAt: number
  ttl?: NodeJS.Timeout
}

const deviceFlows = new Map<string, ActiveFlow>()

export const hasPendingDeviceLogin = () =>
  [...deviceFlows.values()].some((flow) => flow.status === 'starting' || flow.status === 'pending')

export async function startGithubDeviceFlow(
  identityRef?: string | null,
  label?: string,
): Promise<DeviceFlowState> {
  const targetId = resolveOrCreateIdentityId(
    identityRef,
    label,
    readNamedIndex(GITHUB_IDENTITIES_FILE).map((i) => i.id),
  )
  const target = resolveGithubTarget(targetId, label)
  ensureGithubWrapper(target)
  const ghAgent = target.cliPath
  if (!rtExists(ghAgent)) throw new Error('gh-agent 未安装')
  if (!target.isDefault) upsertNamedIndex(GITHUB_IDENTITIES_FILE, target.id, target.label)

  const id = randomBytes(6).toString('hex')
  const child = rtSpawn(
    ghAgent,
    ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web'],
    {
      env: { ...RUNTIME_BASE_ENV, ...proxyEnv(), GH_BROWSER: 'echo', GH_PROMPT_DISABLED: '1' },
    },
  )

  const flow: ActiveFlow = {
    id,
    child,
    output: '',
    status: 'starting',
    code: null,
    url: null,
    startedAt: Date.now(),
  }
  flow.ttl = setTimeout(() => {
    try {
      child.kill()
    } catch {
      /* gone */
    }
  }, DEVICE_FLOW_TTL_MS)
  deviceFlows.set(id, flow)

  const collect = (chunk: Buffer) => {
    flow.output = (flow.output + chunk.toString()).slice(-8000)
    const code = /\b([0-9A-Z]{4}-[0-9A-Z]{4})\b/.exec(flow.output)?.[1]
    const url = /(https:\/\/github\.com\/login\/device)/.exec(flow.output)?.[1]
    if (code) flow.code = code
    if (url) flow.url = url
    if (flow.code && flow.url && flow.status === 'starting') flow.status = 'pending'
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  child.stdin?.end()
  child.on('exit', async (code) => {
    clearTimeout(flow.ttl)
    flow.status = code === 0 ? 'done' : 'error'
    flow.exitCode = code ?? -1
    if (code === 0) {
      const status = await run(ghAgent, ['auth', 'status'], 30_000, proxyEnv())
      flow.detail = (status.stdout || status.stderr).slice(0, 800)
      invalidateIdentity()
    }
    setTimeout(() => deviceFlows.delete(id), 5 * 60_000)
  })

  const deadline = Date.now() + 30_000
  while (Date.now() < deadline && !(flow.code && flow.url)) {
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  if (!flow.code) {
    flow.status = 'error'
    return { id, status: 'error', output: flow.output.slice(-1200) }
  }
  return { id, status: flow.status, code: flow.code, url: flow.url }
}

export function githubDeviceStatus(id: string): DeviceFlowState {
  const flow = deviceFlows.get(id)
  if (!flow) return { status: 'unknown' }
  return {
    status: flow.status,
    code: flow.code,
    url: flow.url,
    output: flow.output.slice(-1200),
    detail: flow.detail ?? '',
  }
}

export function cancelGithubDeviceFlow(id: string) {
  const flow = deviceFlows.get(id)
  if (!flow) return { cancelled: false }
  clearTimeout(flow.ttl)
  try {
    flow.child.kill()
  } catch {
    /* gone */
  }
  deviceFlows.delete(id)
  return { cancelled: true }
}

function extractQr(text: string): string {
  const lines = text.split('\n').filter((line) => /[█▀▄]/.test(line))
  return lines.length >= 5 ? lines.join('\n') : ''
}

export async function startFeishuDeviceFlow(
  identityRef?: string | null,
  label?: string,
): Promise<DeviceFlowState> {
  const targetId = resolveOrCreateIdentityId(
    identityRef,
    label,
    readNamedIndex(FEISHU_IDENTITIES_FILE).map((i) => i.id),
  )
  const target = resolveFeishuTarget(targetId, label)
  ensureFeishuWrapper(target)
  const larkBot = target.cliPath
  if (!rtExists(larkBot)) throw new Error('lark-bot 未安装')
  if (!target.isDefault) upsertNamedIndex(FEISHU_IDENTITIES_FILE, target.id, target.label)

  const id = randomBytes(6).toString('hex')
  const child = rtSpawn(larkBot, ['config', 'init', '--new', '--force-init'], {
    env: { ...RUNTIME_BASE_ENV, ...proxyEnv(), LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1' },
  })

  const flow: ActiveFlow = {
    id,
    kind: 'feishu',
    child,
    output: '',
    status: 'starting',
    code: null,
    url: null,
    startedAt: Date.now(),
  }
  flow.ttl = setTimeout(() => {
    try {
      child.kill()
    } catch {
      /* gone */
    }
  }, DEVICE_FLOW_TTL_MS)
  deviceFlows.set(id, flow)

  const collect = (chunk: Buffer) => {
    flow.output = (flow.output + chunk.toString()).slice(-20000)
    const page = /(https:\/\/open\.(?:feishu|lar[k]?s?)\.[a-z.]+\/\S*user_code=[A-Za-z0-9-]+)/.exec(
      flow.output,
    )?.[1]
    const generic = /(https:\/\/open\.[a-z.]+\/[^\s"']+user_code=[A-Za-z0-9-]+)/.exec(flow.output)?.[1]
    const userCode = /user_code=([A-Za-z0-9-]+)/.exec(flow.output)?.[1]
    if (page || generic) flow.url = page ?? generic ?? null
    if (userCode) flow.code = userCode
    if (flow.url && flow.status === 'starting') flow.status = 'pending'
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  child.stdin?.end()
  child.on('exit', async (exitCode) => {
    clearTimeout(flow.ttl)
    flow.exitCode = exitCode ?? -1
    if (exitCode === 0) {
      await run(larkBot, ['config', 'strict-mode', 'bot'], 30_000)
      const status = await run(larkBot, ['auth', 'status'], 60_000)
      const text = status.stdout || status.stderr
      flow.detail = text.slice(0, 900)
      flow.status = /"bot"\s*:\s*\{[^}]*"status"\s*:\s*"ready"/.test(text) ? 'done' : 'error'
      if (flow.status === 'error') flow.output = text.slice(-1200)
      invalidateIdentity()
    } else {
      flow.status = 'error'
    }
    setTimeout(() => deviceFlows.delete(id), 5 * 60_000)
  })

  const deadline = Date.now() + 45_000
  while (Date.now() < deadline && !flow.url) {
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  if (!flow.url) {
    return { id, status: flow.status, url: null, code: null, output: flow.output.slice(-1500) }
  }
  return { id, status: flow.status, url: flow.url, code: flow.code, qr: extractQr(flow.output) }
}

export function feishuDeviceStatus(id: string): DeviceFlowState {
  const flow = deviceFlows.get(id)
  if (!flow) return { status: 'unknown' }
  return {
    status: flow.status,
    url: flow.url,
    code: flow.code,
    output: flow.output.slice(-1500),
    detail: flow.detail ?? '',
  }
}

export function sweepStrayFlows(): string[] {
  const killed: string[] = []
  for (const pattern of ['lark-cli config init --new', 'gh auth login --web']) {
    try {
      rtExecSync('pkill', ['-f', pattern], { timeout: 5000 })
      killed.push(pattern)
    } catch {
      /* nothing matched */
    }
  }
  return killed
}

const FEISHU_REQUIRED_SCOPES = [
  { scope: 'im:message:readonly', why: '读群历史、批量取消息、线程消息（补收依赖）' },
  { scope: 'im:message.group_msg', why: '读群里其他人的消息，不只是发给机器人的' },
  { scope: 'im:message:send_as_bot', why: '以机器人身份回复' },
  { scope: 'im:chat:readonly', why: '列群、读群信息与成员' },
  { scope: 'im:resource', why: '下载消息里的图片和文件' },
]
const FEISHU_REQUIRED_EVENTS = ['im.message.receive_v1']

const FEISHU_ERROR_HINTS: Record<number, string> = {
  230027:
    '机器人缺权限：到飞书开放平台「权限管理」加上 im:message:readonly 与 im:message.group_msg，再「创建版本并发布」，管理员审批后才生效',
  99991672: '应用未开通或已停用',
  230013: '机器人不在该群里：把应用加进这个群',
  99991663: '应用凭证无效：App ID / App Secret 需要重新配置',
}

export async function listFeishuChats(identityRef?: string | null): Promise<FeishuChatsResponse> {
  const larkBot = resolveFeishuTarget(identityRef).cliPath
  if (!rtExists(larkBot)) return { ok: false, chats: [], error: 'lark-bot 未安装' }
  const result = await run(larkBot, ['im', '+chat-list', '--json'], 60_000)
  const text = result.stdout || result.stderr
  let payload: any
  try {
    payload = JSON.parse(text.slice(text.indexOf('{')))
  } catch {
    return { ok: false, chats: [], error: text.slice(0, 400) || '输出不是 JSON' }
  }
  if (payload.ok === false) {
    const error = payload.error ?? {}
    return { ok: false, chats: [], error: error.message ?? 'lark-cli 调用失败', code: error.code ?? null }
  }
  const candidates = [
    payload.data?.chats,
    payload.data?.items,
    payload.items,
    payload.chats,
    payload.data,
    payload.result?.chats,
  ]
  const rawList: any[] = candidates.find(Array.isArray) ?? []
  const chats = rawList
    .map((item) => ({
      chatId: item.chat_id ?? item.chatId ?? item.id ?? '',
      name: item.name ?? item.title ?? item.chat_name ?? '',
      members: item.user_count ?? item.member_count ?? null,
    }))
    .filter((item) => /^oc_[A-Za-z0-9]+$/.test(item.chatId))
  return { ok: true, chats, next: payload.page_token ?? payload.data?.page_token ?? null }
}

/** 从机器人已加入的群成员中汇总飞书用户（复用 im:chat:readonly 权限，不额外申请通讯录权限）。 */
export async function listFeishuUsers(
  identityRef?: string | null,
  chatIds?: string[],
): Promise<{ ok: boolean; users: { id: string; name: string; chatName?: string }[]; error?: string }> {
  const larkBot = resolveFeishuTarget(identityRef).cliPath
  if (!rtExists(larkBot)) return { ok: false, users: [], error: 'lark-bot 未安装' }

  const chatRes = await listFeishuChats(identityRef)
  if (!chatRes.ok) {
    return { ok: false, users: [], error: chatRes.error ?? '未能读取飞书群列表' }
  }
  const filterSet = chatIds?.length ? new Set(chatIds.filter((id) => /^oc_[A-Za-z0-9]+$/.test(id))) : null
  const targets = chatRes.chats
    .filter((chat) => !filterSet || filterSet.has(chat.chatId))
    .slice(0, 10)

  if (!targets.length) {
    return { ok: true, users: [] }
  }

  const usersById = new Map<string, { id: string; name: string; chatName?: string }>()
  let lastError: string | undefined

  for (const chat of targets) {
    const params = JSON.stringify({ member_id_type: 'open_id', page_size: 100 })
    const result = await run(
      larkBot,
      ['api', 'GET', `/open-apis/im/v1/chats/${chat.chatId}/members`, '--params', params],
      15_000,
    )
    const text = result.stdout || result.stderr
    const brace = text.indexOf('{')
    if (brace < 0) {
      lastError = text.slice(0, 240) || '输出不是 JSON'
      continue
    }
    try {
      const payload = JSON.parse(text.slice(brace))
      if (payload.ok === false || (typeof payload.code === 'number' && payload.code !== 0)) {
        lastError = payload.error?.message ?? payload.msg ?? `错误 ${payload.code}`
        continue
      }
      const items: any[] = payload.data?.items ?? payload.items ?? []
      for (const item of items) {
        const id = String(item.member_id ?? item.open_id ?? item.id ?? '').trim()
        if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) continue
        const name = String(item.name ?? item.member_name ?? id).trim() || id
        if (!usersById.has(id)) {
          usersById.set(id, { id, name, ...(chat.name ? { chatName: chat.name } : {}) })
        }
      }
    } catch {
      lastError = '解析群成员响应失败'
    }
  }

  const users = [...usersById.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  if (!users.length && lastError) return { ok: false, users: [], error: lastError }
  return { ok: true, users }
}

export async function probeFeishu(identityRef?: string | null): Promise<FeishuProbeResponse> {
  const larkBot = resolveFeishuTarget(identityRef).cliPath
  if (!rtExists(larkBot)) return { ok: false, botOk: false, historyOk: false, error: 'lark-bot 未安装' }

  let appId: string | null = null
  try {
    const shown = await run(larkBot, ['config', 'show'], 30_000)
    appId = /"appId":\s*"([^"]+)"/.exec(shown.stdout || '')?.[1] ?? null
  } catch {
    /* ignore */
  }

  const listed = await run(larkBot, ['im', '+chat-list', '--json'], 60_000)
  const listedText = listed.stdout || listed.stderr
  let payload: any
  try {
    payload = JSON.parse(listedText.slice(listedText.indexOf('{')))
  } catch {
    return { ok: false, botOk: false, historyOk: false, appId, error: listedText.slice(0, 300) }
  }
  if (payload.ok === false) {
    const error = payload.error ?? {}
    return {
      ok: false,
      botOk: false,
      historyOk: false,
      appId,
      code: error.code ?? null,
      error: error.message ?? 'list chats failed',
      hint: FEISHU_ERROR_HINTS[error.code] ?? error.hint ?? '',
      requiredScopes: FEISHU_REQUIRED_SCOPES,
      requiredEvents: FEISHU_REQUIRED_EVENTS,
    }
  }
  const chats: string[] = (payload.data?.chats ?? payload.data?.items ?? payload.items ?? [])
    .map((item: any) => item.chat_id ?? item.chatId)
    .filter(Boolean)
  if (!chats.length) {
    return {
      ok: true,
      botOk: true,
      historyOk: null,
      appId,
      chats: 0,
      note: '机器人还没加入任何群',
      requiredScopes: FEISHU_REQUIRED_SCOPES,
      requiredEvents: FEISHU_REQUIRED_EVENTS,
    }
  }

  const probe = await run(
    larkBot,
    [
      'api',
      'GET',
      '/open-apis/im/v1/messages',
      '--params',
      JSON.stringify({ container_id_type: 'chat', container_id: chats[0], page_size: 1 }),
    ],
    60_000,
  )
  const probeText = probe.stdout || probe.stderr
  let history: any
  try {
    history = JSON.parse(probeText.slice(probeText.indexOf('{')))
  } catch {
    history = { ok: false }
  }
  const code = history.error?.code ?? null
  return {
    ok: Boolean(history.ok),
    botOk: true,
    historyOk: Boolean(history.ok),
    appId,
    chats: chats.length,
    code,
    error: history.error?.message ?? (history.ok ? '' : 'history read failed'),
    hint: code ? (FEISHU_ERROR_HINTS[code] ?? history.error?.hint ?? '') : '',
    requiredScopes: FEISHU_REQUIRED_SCOPES,
    requiredEvents: FEISHU_REQUIRED_EVENTS,
  }
}
