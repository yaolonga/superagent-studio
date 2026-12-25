import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import WebSocket from 'ws'
import type { AssistantScreenshotMeta } from '../../../shared/assistant.js'
import { PATHS } from '../../infra/exec.js'
import {
  IS_WIN_HOST,
  WSL_INFO,
  rtExists,
  rtMkdir,
  rtReadBuffer,
  rtRemoveFileSync,
  rtWriteBuffer,
  toHostPath,
} from '../../infra/runtime.js'
import { DEFAULT_HOST_ASSISTANT_DIR } from './store.js'

const SAFE_SHOT_ID_RE = /^shot_[A-Za-z0-9_-]{8,40}$/
const SAFE_HASH_ROUTE_RE = /^#\/[A-Za-z0-9._~!$&'()*+,;=:@/?%-]*$/
const MAX_KEPT_SCREENSHOTS = 50
const DEFAULT_WIDTH = 1440
const DEFAULT_HEIGHT = 900
const DEFAULT_WAIT_MS = 1200

export interface ScreenshotContextProvider {
  getBaseUrl(): string
  getToken(): string
}

let contextProvider: ScreenshotContextProvider | null = null

export function configureScreenshotContext(provider: ScreenshotContextProvider): void {
  contextProvider = provider
}

export function normalizeStudioScreenshotRoute(raw?: string, fallback?: string): string {
  const candidate = (raw?.trim() || fallback?.trim() || '#/g/projects').slice(0, 300)
  if (!candidate) return '#/g/projects'
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    throw new Error('截图工具仅允许截取 Studio 内部 hash 路由（例如 #/g/projects），禁止访问外部 URL')
  }
  const normalized = candidate.startsWith('#/') ? candidate : candidate.startsWith('/') ? `#${candidate}` : `#/${candidate}`
  if (!SAFE_HASH_ROUTE_RE.test(normalized)) {
    throw new Error(`非法的 Studio 路由：${normalized}`)
  }
  return normalized
}

export function isVisionCapableModel(modelId: string): boolean {
  return /(?:gemini|gemma-3|gpt-4o|gpt-4\.1|gpt-5|o[134]-|claude-3|claude-4|sonnet|opus|haiku|qwen.*vl|qvq|glm-4v|doubao.*vision|kimi.*vl|vision|multimodal)/i.test(modelId)
}

function whichBinary(name: string): string | null {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which'
    const res = spawnSync(cmd, [name], { encoding: 'utf8', windowsHide: true, timeout: 5_000 })
    if (res.status !== 0) return null
    const line = (res.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean)
    return line && existsSync(line) ? line : null
  } catch {
    return null
  }
}

function findPlaywrightChromium(rootDir: string): string | null {
  if (!existsSync(rootDir)) return null
  try {
    const entries = readdirSync(rootDir).filter((name) => /^chromium-\d+/.test(name)).sort().reverse()
    for (const entry of entries) {
      const candidates = process.platform === 'win32'
        ? [
            join(rootDir, entry, 'chrome-win', 'chrome.exe'),
            join(rootDir, entry, 'chrome-win64', 'chrome.exe'),
          ]
        : process.platform === 'darwin'
          ? [
              join(rootDir, entry, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
              join(rootDir, entry, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
            ]
          : [
              join(rootDir, entry, 'chrome-linux', 'chrome'),
              join(rootDir, entry, 'chrome-linux64', 'chrome'),
            ]
      for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate
      }
    }
  } catch {
    /* ignore */
  }
  return null
}

export function findHeadlessBrowserExecutable(): string | null {
  const envPath = process.env.STUDIO_SCREENSHOT_BROWSER?.trim()
  if (envPath && existsSync(envPath)) return envPath

  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ]
    for (const c of candidates) {
      if (existsSync(c)) return c
    }
    const localAppData = process.env.LOCALAPPDATA
    if (localAppData) {
      const found = findPlaywrightChromium(join(localAppData, 'ms-playwright'))
      if (found) return found
    }
    return whichBinary('chrome') || whichBinary('msedge') || whichBinary('chromium')
  }

  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ]
    for (const c of candidates) {
      if (existsSync(c)) return c
    }
    return findPlaywrightChromium(join(homedir(), 'Library', 'Caches', 'ms-playwright'))
      || whichBinary('chromium')
      || whichBinary('google-chrome')
  }

  const linuxCandidates = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/snap/bin/chromium',
  ]
  for (const c of linuxCandidates) {
    if (existsSync(c)) return c
  }
  return whichBinary('chromium')
    || whichBinary('chromium-browser')
    || whichBinary('google-chrome')
    || findPlaywrightChromium(join(homedir(), '.cache', 'ms-playwright'))
}

function getStorage(options?: { baseDir?: string; useRuntimeStorage?: boolean }) {
  const useRuntime = options?.useRuntimeStorage ?? (!IS_WIN_HOST || WSL_INFO.available)
  const dir = options?.baseDir
    ? (useRuntime ? posix.join(options.baseDir, 'screenshots') : join(options.baseDir, 'screenshots'))
    : (useRuntime ? posix.join(PATHS.state, 'assistant', 'screenshots') : join(DEFAULT_HOST_ASSISTANT_DIR, 'screenshots'))
  return { useRuntime, dir }
}

function pruneOldScreenshots(dir: string, useRuntime: boolean): void {
  try {
    const hostDir = useRuntime ? toHostPath(dir) : dir
    if (!existsSync(hostDir)) return
    const files = readdirSync(hostDir)
      .filter((name) => /^shot_[A-Za-z0-9_-]+\.png$/.test(name))
      .map((name) => ({ name, mtimeMs: statSync(join(hostDir, name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const stale of files.slice(MAX_KEPT_SCREENSHOTS)) {
      const target = useRuntime ? posix.join(dir, stale.name) : join(dir, stale.name)
      try {
        if (useRuntime) rtRemoveFileSync(target)
        else unlinkSync(target)
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

export function readScreenshotFile(
  id: string,
  options?: { baseDir?: string; useRuntimeStorage?: boolean },
): Buffer | null {
  if (!SAFE_SHOT_ID_RE.test(id)) return null
  const { useRuntime, dir } = getStorage(options)
  const target = useRuntime ? posix.join(dir, `${id}.png`) : join(dir, `${id}.png`)
  try {
    if (useRuntime) return rtExists(target) ? rtReadBuffer(target) : null
    return existsSync(target) ? readFileSync(target) : null
  } catch {
    return null
  }
}

class CdpClient {
  private nextId = 1
  private readonly pending = new Map<number, {
    resolve: (value: any) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()
  private readonly eventWaiters = new Map<string, Array<() => void>>()

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as { id?: number; method?: string; result?: any; error?: { message?: string } }
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id)
          if (!entry) return
          this.pending.delete(msg.id)
          clearTimeout(entry.timer)
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP 命令失败'))
          else entry.resolve(msg.result)
        } else if (msg.method) {
          const waiters = this.eventWaiters.get(msg.method)
          if (waiters?.length) {
            this.eventWaiters.delete(msg.method)
            for (const fn of waiters) fn()
          }
        }
      } catch {
        /* ignore malformed event */
      }
    })
  }

  send<T = any>(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs = 15_000): Promise<T> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP 超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      const payload: Record<string, unknown> = { id, method }
      if (params) payload.params = params
      if (sessionId) payload.sessionId = sessionId
      this.ws.send(JSON.stringify(payload), (err) => {
        if (err) {
          this.pending.delete(id)
          clearTimeout(timer)
          reject(err)
        }
      })
    })
  }

  waitForEvent(method: string, timeoutMs = 15_000): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const list = this.eventWaiters.get(method)
        if (list) this.eventWaiters.set(method, list.filter((fn) => fn !== done))
        resolve()
      }, timeoutMs)
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      const list = this.eventWaiters.get(method) ?? []
      list.push(done)
      this.eventWaiters.set(method, list)
    })
  }

  close(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('CDP 连接已关闭'))
    }
    this.pending.clear()
    try {
      this.ws.close()
    } catch {
      /* ignore */
    }
  }
}

async function waitForDevToolsWs(
  stderrChunks: () => string,
  userDataDir: string,
  timeoutMs = 12_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  const portFile = join(userDataDir, 'DevToolsActivePort')
  while (Date.now() < deadline) {
    const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/.exec(stderrChunks())
    if (match) return match[1]!
    if (existsSync(portFile)) {
      try {
        const lines = readFileSync(portFile, 'utf8').trim().split(/\r?\n/)
        if (lines.length >= 2 && /^\d+$/.test(lines[0]!.trim()) && lines[1]!.trim().startsWith('/')) {
          return `ws://127.0.0.1:${lines[0]!.trim()}${lines[1]!.trim()}`
        }
      } catch {
        /* wait for flush */
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('无头浏览器启动超时（未能连接 DevTools 端口）')
}

export interface CaptureStudioScreenshotOptions {
  route?: string
  fallbackRoute?: string
  fullPage?: boolean
  width?: number
  height?: number
  waitMs?: number
  baseDir?: string
  useRuntimeStorage?: boolean
}

export interface CaptureStudioScreenshotResult {
  meta: AssistantScreenshotMeta
  base64: string
  hostPath: string
  runtimePath: string
}

export async function captureStudioPageScreenshot(
  options: CaptureStudioScreenshotOptions = {},
): Promise<CaptureStudioScreenshotResult> {
  if (!contextProvider) {
    throw new Error('截图服务尚未初始化（缺少 Studio 本机地址与凭证上下文）')
  }
  const executable = findHeadlessBrowserExecutable()
  if (!executable) {
    throw new Error(
      '未检测到可用的无头浏览器（Chrome / Edge / Chromium）。请在服务器上安装 Chromium（如 apt install -y chromium fonts-noto-cjk）或设置环境变量 STUDIO_SCREENSHOT_BROWSER。',
    )
  }

  const route = normalizeStudioScreenshotRoute(options.route, options.fallbackRoute)
  const width = Math.min(1920, Math.max(800, Math.round(Number(options.width) || DEFAULT_WIDTH)))
  const height = Math.min(1200, Math.max(600, Math.round(Number(options.height) || DEFAULT_HEIGHT)))
  const waitMs = Math.min(5_000, Math.max(300, Math.round(Number(options.waitMs) || DEFAULT_WAIT_MS)))
  const fullPage = Boolean(options.fullPage)

  const baseUrl = contextProvider.getBaseUrl().replace(/\/+$/, '')
  const parsedBase = new URL(baseUrl)
  if (!['127.0.0.1', 'localhost', '::1'].includes(parsedBase.hostname)) {
    throw new Error('无头截图仅允许访问本机回环地址')
  }
  const targetUrl = `${baseUrl}/${route}`
  const token = contextProvider.getToken()

  const userDataDir = mkdtempSync(join(tmpdir(), 'studio-shot-'))
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--mute-audio',
    '--hide-scrollbars',
    `--window-size=${width},${height}`,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ]
  if (process.platform === 'linux') {
    args.unshift('--no-sandbox', '--disable-setuid-sandbox')
  }

  let stderr = ''
  const child = spawn(executable, args, {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  child.stderr?.setEncoding('utf8').on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-8_000)
  })

  let cdp: CdpClient | null = null
  try {
    const wsUrl = await waitForDevToolsWs(() => stderr, userDataDir, 15_000)
    const ws = new WebSocket(wsUrl)
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('连接 CDP WebSocket 超时')), 8_000)
      ws.once('open', () => { clearTimeout(t); resolve() })
      ws.once('error', (err) => { clearTimeout(t); reject(err) })
    })
    cdp = new CdpClient(ws)

    const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    })

    await cdp.send('Page.enable', undefined, sessionId)
    await cdp.send('Network.enable', undefined, sessionId)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId)
    await cdp.send('Network.setCookie', {
      name: 'pm-token',
      value: token,
      url: baseUrl,
      path: '/',
      httpOnly: true,
      sameSite: 'Strict',
    }, sessionId)

    const loaded = cdp.waitForEvent('Page.loadEventFired', 15_000)
    await cdp.send('Page.navigate', { url: targetUrl }, sessionId)
    await loaded
    await new Promise((r) => setTimeout(r, waitMs))

    // 脱敏密码输入并隐藏助手面板，避免泄露密钥或递归套娃。
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        try {
          const style = document.createElement('style');
          style.textContent = '.studio-assistant-panel, .studio-assistant-resizer { display: none !important; } .app.assistant-open { grid-template-columns: 258px minmax(0, 1fr) !important; }';
          document.head.appendChild(style);
          document.querySelectorAll('input[type="password"]').forEach((el) => { el.value = ''; el.placeholder = '••••••'; });
        } catch {}
      })()`,
    }, sessionId).catch(() => {})
    await new Promise((r) => setTimeout(r, 120))

    const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: fullPage,
      fromSurface: true,
    }, sessionId, 20_000)
    if (!shot?.data) throw new Error('浏览器未返回截图数据')

    const buffer = Buffer.from(shot.data, 'base64')
    const id = `shot_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const { useRuntime, dir } = getStorage(options)
    const runtimePath = useRuntime ? posix.join(dir, `${id}.png`) : join(dir, `${id}.png`)
    if (useRuntime) {
      rtMkdir(dir)
      rtWriteBuffer(runtimePath, buffer, 0o600)
    } else {
      mkdirSync(dir, { recursive: true })
      writeFileSync(runtimePath, buffer, { mode: 0o600 })
    }
    const hostPath = useRuntime ? toHostPath(runtimePath) : runtimePath
    pruneOldScreenshots(dir, useRuntime)

    const meta: AssistantScreenshotMeta = {
      id,
      url: `/api/assistant/screenshots/${id}`,
      route,
      width,
      height,
      fullPage,
      size: buffer.byteLength,
      createdAt: new Date().toISOString(),
    }
    return { meta, base64: shot.data, hostPath, runtimePath }
  } finally {
    cdp?.close()
    try {
      if (child.exitCode === null) child.kill('SIGTERM')
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      try {
        rmSync(userDataDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }, 600).unref?.()
  }
}
