import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { dirname, extname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatServerAddress, localServerUrl } from '../shared/server-address.js'
import { isProfileUp } from '../shared/types.js'
import { keyFromEnv, listDir, readOverlay, readProfilePackage, readProject } from './infra/dsh-client.js'
import {
  HOST,
  LOGS,
  PATHS,
  PORT,
  PROFILES,
  RUNTIME,
  TOKEN,
  getPanelProxyEnabled,
  getProxyConfig,
  isPortListening,
  proxyEnv,
  run,
  saveProxyConfig,
  setPanelProxyEnabled,
  testProxyConnection,
} from './infra/exec.js'
import { ROOT_DIR_NAME } from './infra/config.js'
import { parsePanelRoute, proxyPanelHttp, proxyPanelUpgrade } from './infra/panel-proxy.js'
import { RUNTIME_HOME, rtReadText, rtStat } from './infra/runtime.js'
import { routeLocalAgents } from './routes/local-agents.js'
import { defaultStore as assistantStore, globalImManager, notificationOutbox, routeAssistant, studioStreamManager } from './routes/assistant.js'
import { routeIntegration, routeMcpHttp } from './routes/integration.js'
import { configureScreenshotContext } from './services/assistant/screenshot.js'
import { configureApprovalSelfMutationBypass } from './services/assistant/ops/shared.js'
import { configureAssistantMutationGuard } from './services/assistant/tools.js'
import { attachLocalAgentAuthTerminal, createLocalAgentAuthTerminalManager } from './services/local-agents/auth-terminal.js'
import { AgentDefaultsConflict } from './services/local-agents/shared/execution-defaults.js'
import { previewProfileAgentDefaults, syncProfileAgentDefaults } from './services/profile/agent-defaults.js'
import { ExecutionHub, routeExecutionHub } from './services/execution-hub/hub.js'
import { createRemoteAgentAuthTerminalManager } from './services/execution-hub/auth-terminal.js'
import { createPortForwarder, type PortForwarder } from './services/port-forwarder.js'
import { describeForwardSettings, readForwardSettings, resolveForwardSettings, saveForwardSettings } from './services/port-forward-settings.js'
import { syncLocalAgentsFromProviders } from './services/local-agents/index.js'
import { routeStudioUpdates } from './routes/studio-updates.js'
import { routeProfileResources } from './routes/profile-resources.js'
import { routeResourceLibraries } from './routes/resource-libraries.js'
import { routeScaffolds } from './routes/scaffolds.js'
import { routeStorage } from './routes/storage.js'
import { startStorageBackgroundScan } from './services/storage/store.js'
import { ensureBundledSuperagent, latestBootstrapJob, readBootstrapJob, startBootstrapJob } from './services/bootstrap.js'
import {
  DEFAULT_MARKET_INDEX,
  catalogPath,
  checkPluginUpdate,
  defaultApiKeyEnv,
  downloadPlugins,
  envHasKey,
  listDownloaded,
  readCatalog,
  readProviders,
  removeDownloaded,
  removeProvider,
  saveProvider,
  searchMarket,
  setMarketIndexes,
  setProviderKey,
  storePath,
  validateSpec,
} from './services/catalog.js'
import { runChecks, runProfileChecks } from './services/checks.js'
import {
  cancelGithubDeviceFlow,
  checkGithubRepo,
  checkRepositoryAccess,
  deleteDingtalkIdentity,
  deleteFeishuIdentity,
  deleteGithubIdentity,
  discoverDingtalkChat,
  feishuDeviceStatus,
  githubDeviceStatus,
  identity,
  identitySummary,
  listDingtalkChats,
  listDingtalkUsers,
  listFeishuChats,
  listFeishuUsers,
  probeDingtalk,
  probeFeishu,
  saveDingtalkApp,
  saveFeishuApp,
  saveGiteaIdentity,
  saveGithubToken,
  startFeishuDeviceFlow,
  startGithubDeviceFlow,
  sweepStrayFlows,
  hasPendingDeviceLogin,
} from './services/identity.js'
import {
  createProfile,
  detail,
  fetchProviderModels,
  listAffectedRunningProfiles,
  overview,
  platformInfo,
  profileSource,
  projectSummary,
  pruneArchive,
  pruneLogs,
  readCreateJob,
  readProfileLifecycleTrace,
  refreshProfileProviders,
  removeProfile,
  repositoryMigrationPreview,
  restartIdleProfiles,
  superviseRunningProfiles,
  saveFeishuSyncChat,
  saveProfileAlias,
  saveProfileModel,
  saveProfileProviders,
  saveSourceAllowed,
  serviceAction,
  sourceConflicts,
  startCreateProfile,
  syncPlugins,
  uploadPlugin,
  hasRunningProfileCreation,
  writeDefaultModel,
} from './services/profile.js'
import { testProviderModel } from './services/provider-model-test.js'
import { saveProfileSource } from './services/profile/source-save.js'
import { readProjectActivity, readProjectEvents } from './services/profile/activity.js'
import { detectRepositoryCapabilities } from './services/repositories/capabilities.js'
import { describeServerSettings, readServerSettings, saveServerSettings } from './services/server-settings.js'
import { buildAuthCookie, createAccessTokenStore } from './services/access-token.js'
import { ReleaseWorkflowConflict, getProfileReleaseWorkflow, saveProfileReleaseWorkflow } from './services/release/service.js'
import {
  applySuperagentSourceUpdate,
  applySuperagentUpdate,
  checkUpdates,
  isSuperagentUpdateRunning,
  rollbackSuperagent,
  saveUpdateConfig,
} from './services/updates.js'
import { portableStartCommand, readStudioContext } from './services/updates/studio/context.js'
import { profileLifecycleStore } from './services/profile/lifecycle/runtime.js'
import { snapshotRunningProfiles } from './services/updates/studio/restore.js'
import {
  configureStudioProfileHooks,
  configureStudioUpdateGuard,
  runPendingStudioRestore,
  studioUpdateInProgress,
} from './services/updates/studio/service.js'

const HERE = dirname(fileURLToPath(import.meta.url))
// In built layout: dist/server/index.mjs -> ../web ; in deployed <root>/web/server/index.mjs -> ../public
const WEB_DIR =
  [resolve(HERE, '../web'), resolve(HERE, '../public'), resolve(HERE, '../../dist/web')].find((dir) =>
    existsSync(join(dir, 'index.html')),
  ) ?? resolve(HERE, '../web')

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(payload)
}

function requestHostname(req: IncomingMessage): string {
  const raw = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
  if (!raw) return '127.0.0.1'
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    return end > 0 ? raw.slice(0, end + 1) : '127.0.0.1'
  }
  const colon = raw.lastIndexOf(':')
  return (colon > 0 ? raw.slice(0, colon) : raw) || '127.0.0.1'
}

const accessToken = createAccessTokenStore({
  initialToken: TOKEN,
  tokenFile: PATHS.tokenFile,
  envOverride:
    process.env.SUPERAGENT_MANAGER_TOKEN_OVERRIDE === '1' ||
    (process.env.SUPERAGENT_MANAGER_TOKEN_OVERRIDE === undefined && Boolean(process.env.PM_TOKEN)),
})

const authed = (req: IncomingMessage, options?: { allowBearer?: boolean }): boolean =>
  accessToken.isAuthenticated(req, options)

const assertProfileName = (raw: string): string => {
  const name = decodeURIComponent(raw)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes('..')) {
    throw new Error(`非法的 profile 名：${name}`)
  }
  return name
}

const readBody = async (req: IncomingMessage, limit = 4 * 1024 * 1024): Promise<any> => {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > limit) throw new Error('请求体超过 4MB 上限')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text ? JSON.parse(text) : {}
}

const readRawBody = async (req: IncomingMessage, limit = 64 * 1024 * 1024): Promise<Buffer> => {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > limit) throw new Error('上传超过 64MB 上限')
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function serveStatic(pathname: string, res: ServerResponse): boolean {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const full = resolve(WEB_DIR, rel)
  if (!full.startsWith(WEB_DIR)) return false
  if (!existsSync(full) || !statSync(full).isFile()) return false
  const mime = MIME[extname(full)] ?? 'application/octet-stream'
  const cacheControl = pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-store'
  res.writeHead(200, { 'content-type': mime, 'cache-control': cacheControl })
  res.end(readFileSync(full))
  return true
}

function renderLoginPage(invalidToken: boolean): string {
  const errHtml = invalidToken ? '<div class="err">访问密钥不正确，请检查后重试。</div>' : ''
  const tokenPath = accessToken.describe().filePath.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 · SuperAgent Studio</title>
<style>
  :root{--bg:#fafafa;--card:#fff;--fg:#111;--muted:#666;--border:#e5e5e5;--err:#b91c1c;--err-bg:#fef2f2;--btn-bg:#111;--btn-fg:#fff}
  @media(prefers-color-scheme:dark){:root{--bg:#111214;--card:#18191c;--fg:#f3f4f6;--muted:#9ca3af;--border:#2b2d31;--err:#fca5a5;--err-bg:rgba(239,68,68,.12);--btn-bg:#f3f4f6;--btn-fg:#111}}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
  .card{width:100%;max-width:400px;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:24px;box-shadow:0 8px 30px rgba(0,0,0,.06)}
  .head{display:flex;align-items:center;gap:10px;margin-bottom:6px}
  h1{margin:0;font-size:17px;font-weight:600}
  p{margin:0 0 16px;font-size:13px;color:var(--muted)}
  .err{margin-bottom:12px;padding:9px 12px;border-radius:8px;font-size:12.5px;color:var(--err);background:var(--err-bg);border:1px solid color-mix(in srgb,var(--err) 30%,transparent)}
  input{width:100%;height:38px;padding:0 12px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--fg);font-size:13.5px;outline:none}
  input:focus{border-color:var(--fg)}
  button{margin-top:10px;width:100%;height:38px;border:0;border-radius:8px;background:var(--btn-bg);color:var(--btn-fg);font-size:13.5px;font-weight:500;cursor:pointer}
  button:hover{opacity:.9}
  .hint{margin-top:16px;padding-top:14px;border-top:1px solid var(--border);font-size:12px;color:var(--muted);line-height:1.7}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;padding:1px 5px;border-radius:4px;border:1px solid var(--border)}
</style>
</head>
<body>
  <form class="card" method="GET" action="/" id="f">
    <div class="head">
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M2.1 7.3c0-.5.5-.8.9-.7 2 .4 3.7 1.2 5 2.6h8.4A6.3 6.3 0 0 1 22.7 15v.9c0 .4-.3.7-.7.7H8a5.9 5.9 0 0 1-5.9-5.9V7.3z"/><path fill="currentColor" d="M14.1 9.2c1.1-1.7 2.8-2.6 5-2.6-.8 1.7-2.2 2.8-4 3.2z" opacity=".85"/><circle cx="17.1" cy="13.4" r="1.05" fill="var(--card)"/></svg>
      <h1>SuperAgent Studio</h1>
    </div>
    <p>请输入访问密钥（Token）登录管理台（也支持直接粘贴完整带 token 的 URL）</p>
    ${errHtml}
    <input id="tok" name="token" type="password" placeholder="输入访问密钥" autocomplete="current-password" autofocus required>
    <button type="submit">登录</button>
    <div class="hint">
      首次启动默认随机生成访问密钥，在服务器终端执行 <code>superagent-studio --print-token</code> 或查看 <code>${tokenPath}</code> 获取；登录后可在「服务器配置 → 访问密钥」修改或重置。
    </div>
  </form>
  <script>
    document.getElementById('f').addEventListener('submit', function () {
      var el = document.getElementById('tok');
      var v = (el.value || '').trim();
      var m = /[?&]token=([^&#\\s]+)/.exec(v);
      el.value = m ? decodeURIComponent(m[1]) : v;
    });
  </script>
</body>
</html>`
}

let activeMutations = 0
const mutationContext = new AsyncLocalStorage<{ ownsMutation: boolean }>()

configureApprovalSelfMutationBypass((fn) => {
  const owns = mutationContext.getStore()?.ownsMutation === true
  if (owns) activeMutations = Math.max(0, activeMutations - 1)
  try {
    return fn()
  } finally {
    if (owns) activeMutations++
  }
})
configureAssistantMutationGuard(async (_opName, fn) => {
  if (studioUpdateInProgress()) {
    throw new Error('管理台正在更新，暂不能修改配置或启动其他操作，请等待更新完成')
  }
  if (mutationContext.getStore()?.ownsMutation === true) {
    return fn()
  }
  activeMutations++
  try {
    return await mutationContext.run({ ownsMutation: true }, fn)
  } finally {
    activeMutations = Math.max(0, activeMutations - 1)
  }
})
configureStudioUpdateGuard(() => {
  if (activeMutations > 0 || isSuperagentUpdateRunning() || latestBootstrapJob()?.status === 'running' || hasRunningProfileCreation() || hasPendingDeviceLogin()) {
    throw new Error('管理台仍有配置保存、插件更新、项目创建或登录任务进行中，请完成后再更新管理台')
  }
})
configureStudioProfileHooks({
  listProfiles: async () => {
    const state = await overview()
    const activeNames = state.profiles
      .filter((profile) => !profile.orphan && (profile.desired === 'running' || isProfileUp(profile.health.state)))
      .map((profile) => profile.name)
    return snapshotRunningProfiles(profileLifecycleStore().list(), activeNames)
  },
  stopProfile: (name) => serviceAction(name, 'stop', { origin: 'maintenance' }),
  startProfile: (name) => serviceAction(name, 'start', { origin: 'maintenance' }),
})

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`)
  let ownsMutation = false
  try {
    if (url.pathname === '/') {
      const provided = url.searchParams.get('token')
      if (provided && accessToken.verify(provided)) {
        res.writeHead(303, {
          location: '/',
          'set-cookie': buildAuthCookie(accessToken.get()),
        })
        res.end()
        return
      }
      if (!authed(req)) {
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(renderLoginPage(provided !== null))
        return
      }
      if (!serveStatic('/', res)) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(`missing web build in ${WEB_DIR}\n`)
      }
      return
    }

    if (url.pathname.startsWith('/panel/')) {
      if (!authed(req)) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('unauthorized\n')
        return
      }
      if (!getPanelProxyEnabled()) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('panel reverse proxy is disabled\n')
        return
      }
      const parsed = parsePanelRoute(req.url ?? '/')
      if (!parsed) {
        res.writeHead(404)
        res.end('invalid panel path\n')
        return
      }
      if (parsed.needsSlashRedirect && parsed.redirectLocation) {
        res.writeHead(302, { location: parsed.redirectLocation })
        res.end()
        return
      }
      const overlay = readOverlay(parsed.profile)
      if (!overlay.port) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(`profile ${parsed.profile} has no configured port\n`)
        return
      }
      proxyPanelHttp(req, res, overlay.port, parsed.prefix, parsed.upstreamPath)
      return
    }

    if (url.pathname === '/mcp') {
      const resolveHubProjectName = (profileId: string) => {
        try {
          return readProject(profileId).alias?.trim() || profileId
        } catch {
          return profileId
        }
      }
      await routeMcpHttp(req, res, url, {
        json,
        readBody,
        hub: executionHub,
        assistantStore,
        listenAddress: formatServerAddress({ host: HOST, port: PORT }),
        portForwardActiveCount: () => portForwarder?.activePorts.length ?? 0,
        studioUpdateInProgress,
        withMutationGuard: async (fn) => {
          activeMutations++
          try {
            return await mutationContext.run({ ownsMutation: true }, fn)
          } finally {
            activeMutations = Math.max(0, activeMutations - 1)
          }
        },
        resolveProjectName: resolveHubProjectName,
      })
      return
    }

    if (!url.pathname.startsWith('/api/')) {
      if (!authed(req)) {
        res.writeHead(401)
        res.end()
        return
      }
      if (serveStatic(url.pathname, res)) return
      res.writeHead(404)
      res.end()
      return
    }

    // Hub discovery is authenticated by its controller-role bearer token, not Manager UI credentials.
    if (url.pathname === '/api/execution-hub/nodes' && req.method === 'GET') {
      if (await routeExecutionHub(req, res, url, executionHub, { json, readBody })) return
    }

    if (!authed(req, { allowBearer: true })) {
      json(res, 401, { error: 'unauthorized' })
      return
    }

    if (url.pathname === '/api/updates/superagent' || url.pathname.startsWith('/api/updates/superagent/')) {
      json(res, 409, {
        code: 'STUDIO_UPDATE_REQUIRED',
        error: '独立 SuperAgent 更新接口已停用，请更新 SuperAgent Studio 后通过管理台更新内置运行时',
      })
      return
    }

    const managerRoute = url.pathname === '/api/updates/studio' || url.pathname.startsWith('/api/updates/studio/')
    const assistantChatRoute = /^\/api\/assistant\/conversations\/[^/]+\/(chat|stop)$/.test(url.pathname)
    if (req.method !== 'GET' && req.method !== 'HEAD' && !managerRoute && !assistantChatRoute) {
      if (studioUpdateInProgress()) {
        json(res, 409, { error: '管理台正在更新，暂不能修改配置或启动其他操作，请等待更新完成' })
        return
      }
      activeMutations++
      ownsMutation = true
    }
    const resolveHubProjectName = (profileId: string) => {
      try {
        return readProject(profileId).alias?.trim() || profileId
      } catch {
        return profileId
      }
    }
    const handleApiRoutes = async () => {
      if (await routeStudioUpdates(req, res, url, { json, readBody })) return true
      if (await routeExecutionHub(req, res, url, executionHub, { json, readBody, managerAuthorized: true, resolveProjectName: resolveHubProjectName })) return true
      if (await routeLocalAgents(req, res, url, { json, readBody })) return true
      if (await routeStorage(req, res, url, { json, hub: executionHub })) return true
      if (await routeIntegration(req, res, url, {
        json,
        readBody,
        hub: executionHub,
        assistantStore,
        listenAddress: formatServerAddress({ host: HOST, port: PORT }),
        portForwardActiveCount: () => portForwarder?.activePorts.length ?? 0,
        studioUpdateInProgress,
        withMutationGuard: async (fn) => {
          if (ownsMutation) return fn()
          activeMutations++
          try {
            return await mutationContext.run({ ownsMutation: true }, fn)
          } finally {
            activeMutations = Math.max(0, activeMutations - 1)
          }
        },
        resolveProjectName: resolveHubProjectName,
      })) return true
      if (await routeAssistant(req, res, url, { json, readBody, hub: executionHub })) return true
      return false
    }
    if (ownsMutation) {
      if (await mutationContext.run({ ownsMutation: true }, handleApiRoutes)) return
    } else if (await handleApiRoutes()) {
      return
    }

    /* ---------- System & Overview ---------- */
    if (url.pathname === '/api/port-forward-settings' && (req.method === 'GET' || req.method === 'PUT')) {
      let settings
      try {
        settings = req.method === 'PUT'
          ? saveForwardSettings(PATHS.configDir, await readBody(req))
          : readForwardSettings(PATHS.configDir)
      } catch (error) {
        json(res, 400, { error: error instanceof Error ? error.message : String(error) })
        return
      }
      json(res, 200, describeForwardSettings(settings, portForwarder, portForwardStartupError))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/overview') {
      json(res, 200, await overview(requestHostname(req)))
      return
    }
    if (url.pathname === '/api/server-settings' && (req.method === 'GET' || req.method === 'PUT')) {
      const context = readStudioContext({ runtimeRoot: RUNTIME })
      const startCommand = portableStartCommand(context, {
        defaultRoot: posix.join(RUNTIME_HOME, ROOT_DIR_NAME),
        explicitWslDistro: process.env.SUPERAGENT_MANAGER_WSL_DISTRO_EXPLICIT === '1',
      })
      const settings = req.method === 'PUT'
        ? saveServerSettings(PATHS.configDir, await readBody(req))
        : readServerSettings(PATHS.configDir)
      json(res, 200, describeServerSettings(
        { host: HOST, port: PORT }, settings, startCommand, process.env.SUPERAGENT_MANAGER_LISTEN_OVERRIDES,
      ))
      return
    }
    if (url.pathname === '/api/access-token' && req.method === 'GET') {
      json(res, 200, accessToken.describe())
      return
    }
    if (url.pathname === '/api/access-token' && req.method === 'PUT') {
      const input = await readBody(req)
      const next = accessToken.setCustom(input?.token)
      res.setHeader('set-cookie', buildAuthCookie(next.token))
      json(res, 200, next)
      return
    }
    if (url.pathname === '/api/access-token/reset' && req.method === 'POST') {
      const next = accessToken.reset()
      res.setHeader('set-cookie', buildAuthCookie(next.token))
      json(res, 200, next)
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/panel-proxy') {
      const input = await readBody(req)
      json(res, 200, { ok: true, enabled: setPanelProxyEnabled(Boolean(input.enabled)) })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/conflicts') {
      json(res, 200, { conflicts: await sourceConflicts() })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/doctor') {
      json(res, 200, await runChecks(RUNTIME))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/platform') {
      json(res, 200, await platformInfo())
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/archive/prune') {
      const input = await readBody(req)
      json(res, 200, await pruneArchive(input.days ?? 7))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/updates') {
      json(res, 200, await checkUpdates(url.searchParams.get('fresh') === '1'))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/updates/config') {
      const input = await readBody(req)
      json(res, 200, { ok: true, updates: saveUpdateConfig(input) })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/updates/superagent/apply') {
      const input = await readBody(req)
      json(res, 200, await applySuperagentUpdate(input.tag))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/updates/superagent/pull') {
      const input = await readBody(req)
      json(res, 200, await applySuperagentSourceUpdate(input.branch))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/updates/superagent/rollback') {
      json(res, 200, await rollbackSuperagent())
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/bootstrap/init') {
      const input = await readBody(req)
      json(res, 200, startBootstrapJob({
        withLark: Boolean(input.withLark),
        withBrowser: Boolean(input.withBrowser),
        upgradeNode: input.upgradeNode === true,
      }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/bootstrap/latest') {
      json(res, 200, { job: latestBootstrapJob() })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/proxy') {
      json(res, 200, getProxyConfig())
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/proxy') {
      const input = await readBody(req)
      json(res, 200, saveProxyConfig(input))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/proxy/test') {
      const input = await readBody(req)
      json(res, 200, await testProxyConnection(input.url))
      return
    }
    const bootJob = /^\/api\/bootstrap\/jobs\/([a-f0-9]+)$/.exec(url.pathname)
    if (bootJob && req.method === 'GET') {
      const job = readBootstrapJob(bootJob[1])
      if (!job) {
        json(res, 404, { error: '初始化任务不存在' })
        return
      }
      json(res, 200, job)
      return
    }

    /* ---------- Identity & Feishu ---------- */
    if (req.method === 'GET' && url.pathname === '/api/identity') {
      json(res, 200, await identity({ fresh: url.searchParams.get('fresh') === '1' }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/identity/summary') {
      json(res, 200, identitySummary())
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/identity/github') {
      const input = await readBody(req)
      json(res, 200, await saveGithubToken(input.token, input.identityRef, input.label))
      return
    }
    if (req.method === 'DELETE' && url.pathname === '/api/identity/github') {
      const id = url.searchParams.get('id') || ''
      json(res, 200, await deleteGithubIdentity(id))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/github/check-repo') {
      const input = await readBody(req)
      json(res, 200, await checkGithubRepo(input.repo, input.identityRef))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/repository/check') {
      const input = await readBody(req)
      json(res, 200, await checkRepositoryAccess(input))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/identity/gitea') {
      const input = await readBody(req)
      json(res, 200, await saveGiteaIdentity(input))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/identity/github/device') {
      const input = await readBody(req).catch(() => ({}))
      json(res, 200, await startGithubDeviceFlow(input.identityRef, input.label))
      return
    }
    const ghDevice = /^\/api\/identity\/github\/device\/([a-f0-9]+)$/.exec(url.pathname)
    if (ghDevice) {
      if (req.method === 'DELETE') {
        json(res, 200, cancelGithubDeviceFlow(ghDevice[1]))
        return
      }
      json(res, 200, githubDeviceStatus(ghDevice[1]))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/identity/feishu') {
      const input = await readBody(req)
      json(
        res,
        200,
        await saveFeishuApp(input.appId, input.appSecret, input.brand, input.identityRef, input.label),
      )
      return
    }
    if (req.method === 'DELETE' && url.pathname === '/api/identity/feishu') {
      const id = url.searchParams.get('id') || ''
      json(res, 200, await deleteFeishuIdentity(id))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/identity/dingtalk') {
      const input = await readBody(req)
      json(
        res,
        200,
        await saveDingtalkApp(input.clientId, input.clientSecret, input.identityRef, input.label),
      )
      return
    }
    if (req.method === 'DELETE' && url.pathname === '/api/identity/dingtalk') {
      const id = url.searchParams.get('id') || ''
      json(res, 200, await deleteDingtalkIdentity(id))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/identity/feishu/device') {
      const input = await readBody(req).catch(() => ({}))
      json(res, 200, await startFeishuDeviceFlow(input.identityRef, input.label))
      return
    }
    const fsDevice = /^\/api\/identity\/feishu\/device\/([a-f0-9]+)$/.exec(url.pathname)
    if (fsDevice) {
      if (req.method === 'DELETE') {
        json(res, 200, cancelGithubDeviceFlow(fsDevice[1]))
        return
      }
      json(res, 200, feishuDeviceStatus(fsDevice[1]))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/feishu/probe') {
      json(res, 200, await probeFeishu(url.searchParams.get('id')))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/dingtalk/probe') {
      json(res, 200, await probeDingtalk(url.searchParams.get('id')))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/feishu/chats') {
      json(res, 200, await listFeishuChats(url.searchParams.get('id')))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/feishu/users') {
      const rawChatIds = url.searchParams.get('chatIds') || ''
      const chatIds = rawChatIds ? rawChatIds.split(',').map((s) => s.trim()).filter(Boolean) : undefined
      json(res, 200, await listFeishuUsers(url.searchParams.get('id'), chatIds))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/dingtalk/chats') {
      json(res, 200, await listDingtalkChats())
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/dingtalk/users') {
      json(res, 200, await listDingtalkUsers())
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/dingtalk/discover') {
      const input = await readBody(req).catch(() => ({}))
      json(res, 200, await discoverDingtalkChat(45_000, input.identityRef))
      return
    }

    /* ---------- Catalog, Plugins & Models ---------- */
    if (req.method === 'GET' && url.pathname === '/api/catalog') {
      const providers = readProviders(RUNTIME)
      providers.providers = providers.providers.map((provider) => ({
        ...provider,
        keyConfigured: envHasKey(RUNTIME, provider.apiKeyEnv),
      }))
      json(res, 200, {
        catalog: readCatalog(RUNTIME),
        downloaded: listDownloaded(RUNTIME),
        providers,
        catalogPath: catalogPath(RUNTIME),
        storePath: storePath(RUNTIME),
        defaultIndex: DEFAULT_MARKET_INDEX,
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/market') {
      json(
        res,
        200,
        await searchMarket(
          RUNTIME,
          url.searchParams.get('q') ?? '',
          Number(url.searchParams.get('limit') ?? 40),
        ),
      )
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/plugin/validate') {
      const input = await readBody(req)
      json(res, 200, {
        checks: await Promise.all((input.specs ?? []).map((spec: string) => validateSpec(RUNTIME, spec))),
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/plugin/download') {
      const input = await readBody(req)
      json(res, 200, await downloadPlugins(RUNTIME, input.specs ?? [], input.source ?? 'manual'))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/plugin/check-update') {
      const input = await readBody(req)
      json(res, 200, await checkPluginUpdate(RUNTIME, String(input.name ?? '')))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/plugin/update') {
      const input = await readBody(req)
      const name = String(input.name ?? '').trim()
      const check = await checkPluginUpdate(RUNTIME, name)
      const targetVersion = String(input.version ?? check.latest ?? '').trim()
      if (!targetVersion) throw new Error(check.error || `无法获取 ${name} 的最新版本`)
      const existing = listDownloaded(RUNTIME).find((item) => item.name === name)
      const dl = await downloadPlugins(RUNTIME, [`${name}@${targetVersion}`], existing?.source || 'manual')
      if (!dl.ok) throw new Error(dl.rejected?.[0]?.error || `更新 ${name} 失败`)

      const runningProfiles: string[] = []
      const profileNames = listDir(PROFILES)
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
      for (const pName of profileNames) {
        const pkg = readProfilePackage(pName)
        if (!pkg.dependencies[name]) continue
        await run(
          posix.join(PATHS.dsh, 'bin', 'dsh'),
          ['plugin', '--profile', pName, 'add', `${name}@${targetVersion}`],
          10 * 60_000,
          proxyEnv(),
        )
        const overlay = readOverlay(pName)
        if (overlay.port && isPortListening(overlay.port)) runningProfiles.push(pName)
      }
      json(res, 200, {
        ok: true,
        name,
        from: check.current,
        to: targetVersion,
        runningProfiles,
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/plugin/remove') {
      const input = await readBody(req)
      json(res, 200, await removeDownloaded(RUNTIME, String(input.name ?? '')))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/plugin/upload') {
      const buffer = await readRawBody(req)
      json(res, 200, await uploadPlugin(url.searchParams.get('filename') ?? '', buffer))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/catalog/market') {
      const input = await readBody(req)
      json(res, 200, { market: setMarketIndexes(RUNTIME, Array.isArray(input.indexes) ? input.indexes : []) })
      return
    }

    const resources = { req, res, url, readBody, readRawBody, json, assertProfileName }
    if (await routeResourceLibraries(resources)) return
    if (await routeScaffolds(resources)) return

    if (req.method === 'POST' && url.pathname === '/api/provider') {
      const input = await readBody(req)
      const provider = { ...(input.provider ?? {}) }
      const existing = readProviders(RUNTIME).providers.find((item) => item.name === provider.name)
      const resolvedEnv =
        String(provider.apiKeyEnv ?? '').trim() ||
        existing?.apiKeyEnv ||
        (provider.name ? defaultApiKeyEnv(String(provider.name)) : '')
      if (resolvedEnv) provider.apiKeyEnv = resolvedEnv
      if (input.key && provider.apiKeyEnv) setProviderKey(RUNTIME, provider.apiKeyEnv, String(input.key))
      const providers = saveProvider(RUNTIME, provider)
      refreshProfileProviders()
      const agentSync = await syncLocalAgentsFromProviders().catch(() => ({ changed: false }))
      const autoRestart = input.restart === true
      const restarted = autoRestart ? await restartIdleProfiles() : { restarted: [], skipped: [] }
      const pendingRestartProfiles = autoRestart
        ? []
        : listAffectedRunningProfiles({
            affected: provider.name ? [String(provider.name)] : undefined,
            includeAllRunning: agentSync.changed,
          })
      json(res, 200, { providers, ...restarted, pendingRestartProfiles })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/provider/remove') {
      const input = await readBody(req)
      const removedName = String(input.name ?? '')
      const providers = removeProvider(RUNTIME, removedName)
      refreshProfileProviders()
      const agentSync = await syncLocalAgentsFromProviders().catch(() => ({ changed: false }))
      const autoRestart = input.restart === true
      const restarted = autoRestart ? await restartIdleProfiles() : { restarted: [], skipped: [] }
      const pendingRestartProfiles = autoRestart
        ? []
        : listAffectedRunningProfiles({
            affected: removedName ? [removedName] : undefined,
            includeAllRunning: agentSync.changed,
          })
      json(res, 200, { providers, ...restarted, pendingRestartProfiles })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/provider/models') {
      const input = await readBody(req)
      json(
        res,
        200,
        await fetchProviderModels(
          String(input.baseURL ?? ''),
          String(input.apiKeyEnv ?? ''),
          String(input.key ?? ''),
          String(input.api ?? ''),
        ),
      )
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/provider/test-model') {
      const input = await readBody(req)
      const providerName = String(input.provider ?? '').trim()
      const model = String(input.model ?? '').trim()
      const provider = readProviders(RUNTIME).providers.find((item) => item.name === providerName)
      if (!provider) throw new Error('找不到该模型提供商，请先保存配置')
      json(res, 200, await testProviderModel(provider, model, keyFromEnv))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/models') {
      const input = await readBody(req)
      const provider = String(input.provider ?? '').trim()
      const model = String(input.model ?? '').trim()
      if (!provider || !model) throw new Error('provider 和 model 都要填')
      writeDefaultModel(provider, model)
      refreshProfileProviders()
      const autoRestart = input.restart === true
      const restarted = autoRestart
        ? await restartIdleProfiles({ onlyInheritingDefault: true })
        : { restarted: [], skipped: [] }
      const pendingRestartProfiles = autoRestart
        ? []
        : listAffectedRunningProfiles({ onlyInheritingDefault: true })
      json(res, 200, { saved: true, provider, model, ...restarted, pendingRestartProfiles })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/models/sync') {
      const input = await readBody(req)
      if (input.profile) {
        const name = assertProfileName(String(input.profile))
        const synced =
          'providers' in input ? saveProfileProviders(name, input.providers).providers : undefined
        const result = await serviceAction(name, 'restart')
        if (!result.ok) throw new Error(result.error || '重启失败')
        json(res, 200, {
          restarted: result.skipped ? [] : [name],
          skipped: result.skipped ? [{ name, reason: result.output || '项目已停止，跳过重启' }] : [],
          ...(synced === undefined ? {} : { providers: synced }),
        })
        return
      }
      refreshProfileProviders()
      json(res, 200, await restartIdleProfiles())
      return
    }

    /* ---------- Profiles ---------- */
    if (req.method === 'POST' && url.pathname === '/api/profile') {
      json(res, 200, await createProfile(await readBody(req)))
      return
    }
    const migrationPreview = /^\/api\/profile\/([^/]+)\/repository-migration-preview$/.exec(url.pathname)
    if (req.method === 'POST' && migrationPreview) {
      const sourceName = assertProfileName(migrationPreview[1])
      const input = await readBody(req)
      json(res, 200, repositoryMigrationPreview(sourceName, input))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/profile/jobs') {
      json(res, 200, startCreateProfile(await readBody(req)))
      return
    }
    const job = /^\/api\/profile\/jobs\/([a-f0-9]+)$/.exec(url.pathname)
    if (job && req.method === 'GET') {
      json(res, 200, readCreateJob(job[1]))
      return
    }
    const summary = /^\/api\/profile\/([^/]+)\/summary$/.exec(url.pathname)
    if (summary && req.method === 'GET') {
      const result = await projectSummary(assertProfileName(summary[1]))
      json(res, result ? 200 : 404, result ?? { error: '项目不存在' })
      return
    }
    const activity = /^\/api\/profile\/([^/]+)\/(activity|events)$/.exec(url.pathname)
    if (activity && req.method === 'GET') {
      const name = assertProfileName(activity[1])
      const result = activity[2] === 'events' ? await readProjectEvents(name) : await readProjectActivity(name)
      json(res, result ? 200 : 503, result ?? { error: '暂时无法读取项目运行信息' })
      return
    }
    const syncChat = /^\/api\/profile\/([^/]+)\/feishu-sync$/.exec(url.pathname)
    if (syncChat && req.method === 'POST') {
      const name = assertProfileName(syncChat[1])
      const input = await readBody(req)
      const overlay = readOverlay(name)
      json(res, 200, await saveFeishuSyncChat(name, overlay.port, input.syncChat, Number(input.revision)))
      return
    }
    const sourceAllowed = /^\/api\/profile\/([^/]+)\/source-allowed$/.exec(url.pathname)
    if (sourceAllowed && req.method === 'POST') {
      const name = assertProfileName(sourceAllowed[1])
      const input = await readBody(req)
      const overlay = readOverlay(name)
      const sourceId = String(input.sourceId ?? '')
      if (!sourceId) throw new Error('缺少 sourceId')
      json(
        res,
        200,
        await saveSourceAllowed(
          name,
          overlay.port,
          sourceId,
          Array.isArray(input.allowed) ? input.allowed : [],
          Number(input.revision),
        ),
      )
      return
    }
    const agentDefaults = /^\/api\/profile\/([^/]+)\/agent-defaults$/.exec(url.pathname)
    if (agentDefaults && (req.method === 'GET' || req.method === 'PUT')) {
      const name = assertProfileName(agentDefaults[1])
      try {
        const result = req.method === 'GET'
          ? await previewProfileAgentDefaults(name)
          : await syncProfileAgentDefaults(name, (await readBody(req))?.confirmation)
        json(res, 200, result)
      } catch (error) {
        if (!(error instanceof AgentDefaultsConflict)) throw error
        json(res, 409, { error: error.message })
      }
      return
    }
    const releaseWorkflow = /^\/api\/profile\/([^/]+)\/release-workflow$/.exec(url.pathname)
    if (releaseWorkflow && (req.method === 'GET' || req.method === 'PUT')) {
      const name = assertProfileName(releaseWorkflow[1])
      try {
        json(res, 200, req.method === 'GET'
          ? await getProfileReleaseWorkflow(name)
          : await saveProfileReleaseWorkflow(name, await readBody(req)))
      } catch (error) {
        if (!(error instanceof ReleaseWorkflowConflict)) throw error
        json(res, 409, { error: error.message })
      }
      return
    }
    const action =
      /^\/api\/profile\/([^/]+)\/(service|plugins|remove|logs|detail|repository-capabilities|source|doctor|model|alias|skills|mcps|shared-env|apply-template)$/.exec(
        url.pathname,
      )
    if (action) {
      const name = assertProfileName(action[1])
      const input = req.method === 'POST' ? await readBody(req) : {}
      if (action[2] === 'detail') {
        json(res, 200, await detail(name, requestHostname(req)))
        return
      }
      if (action[2] === 'repository-capabilities' && req.method === 'GET') {
        const provider = url.searchParams.get('provider') ?? readProject(name).repository?.provider
        if (provider !== 'github' && provider !== 'gitea') throw new Error('请指定有效的代码库平台')
        const overlay = readOverlay(name)
        const settings = overlay.port
          ? await detail(name)
              .then((result) => result.settings)
              .catch(() => null)
          : null
        json(res, 200, detectRepositoryCapabilities(settings, provider))
        return
      }
      if (action[2] === 'doctor') {
        json(res, 200, await runProfileChecks(RUNTIME, name))
        return
      }
      if (action[2] === 'model' && req.method === 'POST') {
        const saved = saveProfileModel(name, input.provider, input.model)
        const project = readProject(name)
        if (Array.isArray(project.providers)) saveProfileProviders(name, project.providers)
        json(res, 200, saved)
        return
      }
      if (action[2] === 'alias' && req.method === 'POST') {
        json(res, 200, saveProfileAlias(name, input.alias))
        return
      }
      if (await routeProfileResources(resources, name, action[2], input)) return
      if (action[2] === 'source') {
        const result = req.method === 'POST'
          ? await saveProfileSource(name, input)
          : await profileSource(name, readOverlay(name).port)
        json(res, 200, result)
        return
      }
      if (action[2] === 'service') {
        json(res, 200, await serviceAction(name, input.action, { origin: 'user' }))
        return
      }
      if (action[2] === 'plugins') {
        json(res, 200, await syncPlugins(name, input.reference))
        return
      }
      if (action[2] === 'remove') {
        json(res, 200, await removeProfile(name, input.confirm))
        return
      }
      if (action[2] === 'logs') {
        const files = listDir(LOGS)
          .filter((e) => e.isFile() && e.name.includes(`-${name}-`))
          .map((e) => ({ name: e.name, at: rtStat(posix.join(LOGS, e.name)).mtimeMs }))
          .sort((a, b) => b.at - a.at)
        const requested = url.searchParams.get('file')
        const chosen = (requested && files.find((f) => f.name === requested)) || files[0]
        const lines = Math.min(1000, Math.max(50, Number(url.searchParams.get('lines') || 200) || 200))
        const tail = chosen
          ? rtReadText(posix.join(LOGS, chosen.name)).split('\n').slice(-lines).join('\n')
          : '（没有日志）'
        json(res, 200, {
          file: chosen?.name ?? null,
          files: files.map((f) => f.name),
          tail,
          lifecycle: readProfileLifecycleTrace(name),
        })
        return
      }
    }

    json(res, 404, { error: 'not found' })
  } catch (error: any) {
    json(res, 400, { error: String(error?.message ?? error) })
  } finally {
    if (ownsMutation) activeMutations--
  }
})

const executionHub = new ExecutionHub(server)
const localAgentAuthTerminal = createLocalAgentAuthTerminalManager({ isAuthenticated: authed })
const remoteAgentAuthTerminal = createRemoteAgentAuthTerminalManager(server, executionHub, { isAuthenticated: authed })
attachLocalAgentAuthTerminal(server, localAgentAuthTerminal)

server.on('upgrade', (req, socket, head) => {
  if (req.url?.startsWith('/ws/execution-hub/')) return
  if (req.url?.startsWith('/ws/remote-agent-auth/')) return
  if (req.url?.startsWith('/ws/local-agent-auth/')) return
  if (!authed(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  if (!getPanelProxyEnabled()) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  const parsed = parsePanelRoute(req.url ?? '/')
  if (!parsed) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  const overlay = readOverlay(parsed.profile)
  if (!overlay.port) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  proxyPanelUpgrade(req, socket, head, overlay.port, parsed.upstreamPath)
})

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason instanceof Error ? reason.stack : reason)
})
process.on('uncaughtException', (error) => {
  console.error('[uncaughtException]', error instanceof Error ? error.stack : error)
})

const profileRecovery = new AbortController()
let portForwarder: PortForwarder | null = null
let stopStorageScan: (() => void) | null = null
let portForwardStartupError: string | undefined
let shuttingDown = false
const stopManager = () => {
  if (shuttingDown) return
  shuttingDown = true
  profileRecovery.abort()
  stopStorageScan?.()
  stopStorageScan = null
  notificationOutbox.stop()
  studioStreamManager.stop()
  void globalImManager.stop().catch(() => {})
  localAgentAuthTerminal.close()
  remoteAgentAuthTerminal.close()
  executionHub.close()
  const forced = setTimeout(() => { server.closeAllConnections(); process.exit(0) }, 3_000)
  forced.unref()
  const closeHttpServer = () => {
    server.close(() => { clearTimeout(forced); process.exit(0) })
    server.closeIdleConnections()
  }
  void (portForwarder?.close() ?? Promise.resolve()).catch((error) => {
    console.error(`[port-forward] 关闭失败：${error instanceof Error ? error.message : String(error)}`)
  }).finally(closeHttpServer)
}
process.once('SIGINT', stopManager)
process.once('SIGTERM', stopManager)

try {
  ensureBundledSuperagent()
} catch (error: any) {
  console.error(`SuperAgent 随包运行时安装失败：${error?.message ?? error}`)
  process.exit(1)
}

const listener = { host: HOST, port: PORT }
const listenError = (error: Error) => {
  console.error(`SuperAgent Studio 无法监听 ${formatServerAddress(listener)}，${error.message}`)
  process.exit(1)
}
server.once('error', listenError)
server.listen(PORT, HOST, async () => {
  server.off('error', listenError)
  configureScreenshotContext({
    getBaseUrl: () => `http://${HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST}:${PORT}`,
    getToken: () => accessToken.get(),
  })
  const encodedToken = encodeURIComponent(accessToken.get())
  console.log(`SuperAgent Studio: ${localServerUrl(listener)}/?token=${encodedToken}`)
  if (HOST === '0.0.0.0' || HOST === '::') {
    const lanAddrs = Object.values(networkInterfaces())
      .flat()
      .filter((item): item is NonNullable<typeof item> =>
        Boolean(item && item.family === 'IPv4' && !item.internal),
      )
      .map((item) => item.address)
    for (const ip of [...new Set(lanAddrs)]) {
      console.log(`network: http://${ip}:${PORT}/?token=${encodedToken}`)
    }
  }
  console.log(`listen: ${formatServerAddress(listener)}`)
  console.log(`runtime: ${RUNTIME}`)
  console.log(`web: ${WEB_DIR}`)
  // 集成测试使用独立运行根；测试启动不清理宿主机日志或认证进程。
  if (process.env.NODE_ENV !== 'test' && process.env.SUPERAGENT_MANAGER_SKIP_STARTUP_CLEANUP !== '1') {
    const pruned = pruneLogs()
    if (pruned) console.log(`pruned ${pruned} old profile logs`)
    const swept = sweepStrayFlows()
    if (swept.length) console.log(`swept stray auth flows: ${swept.join(', ')}`)
  }
  if (process.env.NODE_ENV !== 'test') {
    try {
      const settings = readForwardSettings(PATHS.configDir)
      if (settings.warning) console.error(`[port-forward] ${settings.warning}`)
      const { config } = resolveForwardSettings(settings.saved)
      if (config) {
        const forwarder = createPortForwarder(config)
        portForwarder = forwarder
        await forwarder.start()
        if (shuttingDown) {
          await forwarder.close()
          portForwarder = null
          return
        }
        if (forwarder.activePorts.length > 0) {
          console.log(
            `[port-forward] ${config.listenHost}:${config.startPort}-${config.endPort} -> ${config.targetHost}:same; active ${forwarder.activePorts.length}/${forwarder.ports.length}`,
          )
        }
        for (const failure of forwarder.failures) {
          console.error(`[port-forward] ${config.listenHost}:${failure.port} 启动失败：${failure.error.message}`)
        }
        if (forwarder.activePorts.length === 0) console.error('[port-forward] 没有端口成功监听')
      }
    } catch (error) {
      portForwarder = null
      portForwardStartupError = error instanceof Error ? error.message : String(error)
      console.error(`[port-forward] 启动失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (shuttingDown) return
  if (process.send && process.env.SUPERAGENT_MANAGER_SUPERVISED === '1') {
    process.send({ type: 'manager-ready', bootId: process.env.SUPERAGENT_MANAGER_BOOT_ID, version: readStudioContext().version })
  }
  // 启动与定时恢复共享同一预算，不阻塞 SuperAgent Studio 就绪。
  if (process.env.NODE_ENV !== 'test') {
    globalImManager.setHub(executionHub)
    setImmediate(() => {
      try { superviseRunningProfiles(profileRecovery.signal) }
      catch { console.error('[profile-watchdog] 启动巡检失败，请检查运行目录及权限') }
      void runPendingStudioRestore().catch((error) => {
        console.error('[studio-update] 自动恢复项目失败：', error instanceof Error ? error.message : error)
      })
      void globalImManager.start().catch((error) => {
        console.error('[assistant-im] 启动失败：', error instanceof Error ? error.message : error)
      })
      notificationOutbox.start()
      studioStreamManager.start()
      stopStorageScan = startStorageBackgroundScan(executionHub)
    })
  }
})

if (process.send && process.env.SUPERAGENT_MANAGER_SUPERVISED === '1') {
  process.on('message', (message: any) => { if (message?.type === 'manager-stop') stopManager() })
  process.once('disconnect', stopManager)
}

const SLOW_MS = 2000
const startedAt = new Map<IncomingMessage, number>()
server.prependListener('request', (req, res) => {
  startedAt.set(req, Date.now())
  res.on('finish', () => {
    const ms = Date.now() - (startedAt.get(req) ?? Date.now())
    startedAt.delete(req)
    const line = `${new Date().toISOString()} ${req.method} ${req.url?.split('?')[0]} ${res.statusCode} ${ms}ms`
    if (ms >= SLOW_MS) console.log(`SLOW ${line}`)
    else if (res.statusCode >= 400) console.log(`ERR  ${line}`)
    else if (process.env.PM_VERBOSE) console.log(line)
  })
})
