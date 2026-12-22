import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { IS_WIN_HOST, WSL_INFO, rtRemoveTree } from '../src/server/infra/runtime'
import type { CatalogResponse, StudioServerSettingsResponse, OverviewResponse, PlatformInfoResponse } from '../src/shared/types'

async function loopbackPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((ready, fail) => server.once('error', fail).listen(0, '127.0.0.1', ready))
  const address = server.address()
  await new Promise<void>(done => server.close(() => done()))
  if (!address || typeof address === 'string') throw new Error('测试端口分配失败')
  return address.port
}

describe('Server API smoke', () => {
  let cliPath: string
  let buildRoot: string | undefined
  let child: ChildProcess | null = null
  let port: number
  let cookie = ''
  const fixtureName = `superagent-studio-smoke-${randomUUID()}`
  const fixtureRoot =
    IS_WIN_HOST && WSL_INFO.available
      ? `/tmp/${fixtureName}`
      : resolve(tmpdir(), fixtureName).replace(/\\/g, '/')
  let store: string
  let env: NodeJS.ProcessEnv

  async function prepareCli(): Promise<string> {
    const selected = process.env.SUPERAGENT_MANAGER_SMOKE_CLI
    if (selected) {
      if (!existsSync(selected)) throw new Error(`SUPERAGENT_MANAGER_SMOKE_CLI 指定的文件不存在 ${selected}`)
      return resolve(selected)
    }
    // Supervisor 根据 package.json 定位 dist/server/index.mjs。临时包沿用项目的 node_modules。
    buildRoot = mkdtempSync(resolve('node_modules/.superagent-studio-smoke-'))
    copyFileSync('package.json', resolve(buildRoot, 'package.json'))
    const outDir = resolve(buildRoot, 'dist/server')
    const { build } = await import('tsup')
    await build({ config: 'tsup.config.ts', outDir, silent: true })
    return resolve(outDir, 'cli.mjs')
  }

  async function start(args: string[]) {
    child = spawn(process.execPath, [cliPath, '--root', fixtureRoot, ...args], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
      env,
    })
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error('server startup timed out')), 15_000)
      child?.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8')
        if (text.includes(`http://127.0.0.1:${port}/?token=`)) {
          clearTimeout(timer)
          resolveReady()
        }
      })
      child?.on('exit', (code) => {
        clearTimeout(timer)
        rejectReady(new Error(`server exited early with code ${code}`))
      })
    })
    const authRes = await fetch(`http://127.0.0.1:${port}/?token=${env.PM_TOKEN}`, { redirect: 'manual' })
    const setCookie = authRes.headers.get('set-cookie') ?? ''
    cookie = setCookie.split(';')[0] ?? ''
  }

  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((done) => child!.once('exit', () => done()))
      if (child.connected) child.send({ type: 'manager-stop' })
      else child.kill()
      await exited
    }
  }

  beforeAll(async () => {
    cliPath = await prepareCli()
    store = mkdtempSync(resolve(tmpdir(), 'superagent-studio-smoke-store-'))
    env = {
      ...process.env,
      SUPERAGENT_STUDIO_HOME: fixtureRoot,
      SUPERAGENT_MANAGER_MANAGER_STORE: store,
      SUPERAGENT_MANAGER_HUB_STATE_FILE: undefined,
      SUPERAGENT_MANAGER_PACKAGE_ROOT: undefined,
      SUPERAGENT_MANAGER_LAUNCH_PACKAGE: undefined,
      SUPERAGENT_MANAGER_PORT_FORWARD: undefined,
      SUPERAGENT_MANAGER_PORT_FORWARD_HOST: undefined,
      SUPERAGENT_MANAGER_PORT_FORWARD_TARGET_HOST: undefined,
      SUPERAGENT_MANAGER_PORT_FORWARD_START: undefined,
      SUPERAGENT_MANAGER_PORT_FORWARD_END: undefined,
      HOST: undefined,
      PORT: undefined,
      PM_TOKEN: `isolated-smoke-${randomUUID()}`,
      NODE_ENV: 'test',
    }
    port = await loopbackPort()
    await start(['--port', String(port)])
  }, 30_000)

  afterAll(async () => {
    try {
      await stop()
    } finally {
      if (buildRoot) rmSync(buildRoot, { recursive: true, force: true, maxRetries: 3 })
      if (store && resolve(store).startsWith(resolve(tmpdir(), 'superagent-studio-smoke-store-'))) {
        rmSync(store, { recursive: true, force: true })
      }
      if (fixtureRoot.endsWith(`/${fixtureName}`)) await rtRemoveTree(fixtureRoot)
    }
  })

  it('renders token login page on unauthenticated root GET and shows error on bad token', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`)
    expect(res.status).toBe(401)
    expect(res.headers.get('content-type')).toContain('text/html')
    const html = await res.text()
    expect(html).toContain('name="token"')

    const badRes = await fetch(`http://127.0.0.1:${port}/?token=wrong-token`)
    expect(badRes.status).toBe(401)
    expect(await badRes.text()).toContain('Token 不正确')
  })

  it('rejects unauthenticated API requests with 401', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/platform`)
    expect(res.status).toBe(401)
  })

  it.skipIf(IS_WIN_HOST && !WSL_INFO.available)('端口转发配置受鉴权保护，保存不启用监听，拒绝无效配置', async () => {
    const endpoint = `http://127.0.0.1:${port}/api/port-forward-settings`
    const input = { enabled: true, listenHost: '192.0.2.10', targetHost: '127.0.0.1', startPort: 19830, endPort: 19840 }
    const get = async () => (await fetch(endpoint, { headers: { cookie } })).json()
    const put = (body: unknown, auth = true) => fetch(endpoint, {
      method: 'PUT', headers: { cookie: auth ? cookie : '', 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    expect((await fetch(endpoint)).status).toBe(401)
    expect((await put(input, false)).status).toBe(401)
    expect(await get()).toMatchObject({ saved: null, active: null, activePorts: [], pendingRestart: false })
    const response = await put(input)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ saved: input, active: null, activePorts: [], pendingRestart: true })
    expect((await put({ ...input, listenHost: '0.0.0.0' })).status).toBe(400)
    expect((await get()).saved).toEqual(input)
    expect((await put({ ...input, enabled: false })).status).toBe(200)
    expect(await get()).toMatchObject({ active: null, pendingRestart: false })
  })

  it('returns a stable update-required conflict for every legacy SuperAgent update path and method', async () => {
    const api = `http://127.0.0.1:${port}/api`
    const paths = [
      '/updates/superagent',
      '/updates/superagent/apply',
      '/updates/superagent/pull',
      '/updates/superagent/rollback',
      '/updates/superagent/legacy/nested',
    ]
    const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
    const expected = {
      code: 'STUDIO_UPDATE_REQUIRED',
      error: '独立 SuperAgent 更新接口已停用，请更新 SuperAgent Studio 后通过管理台更新内置运行时',
    }

    for (const path of paths) {
      for (const method of methods) {
        const hasBody = method !== 'GET' && method !== 'HEAD'
        const response = await fetch(`${api}${path}`, {
          method,
          headers: { cookie, ...(hasBody ? { 'content-type': 'application/json' } : {}) },
          ...(hasBody ? { body: '{' } : {}),
        })
        expect(response.status, `${method} ${path}`).toBe(409)
        expect(response.headers.get('content-type')).toContain('application/json')
        if (method !== 'HEAD') expect(await response.json()).toEqual(expected)
      }
    }

    const unauthenticated = await fetch(`${api}/updates/superagent/apply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    })
    expect(unauthenticated.status).toBe(401)

    const managerStatus = await fetch(`${api}/updates/studio`, { headers: { cookie } })
    expect(managerStatus.status).toBe(200)
  })

  it.skipIf(IS_WIN_HOST && !WSL_INFO.available)('保存监听配置不改变当前 Hub，下一次 CLI 启动读取新地址', async () => {
    const api = `http://127.0.0.1:${port}/api`
    const settings = `${api}/server-settings`
    const active = { host: '127.0.0.1', port }
    const saved = { host: '::1', port: await loopbackPort() }
    const get = async (): Promise<StudioServerSettingsResponse> =>
      (await fetch(settings, { headers: { cookie } })).json()
    const put = (input: unknown, auth = true) => fetch(settings, {
      method: 'PUT', headers: { cookie: auth ? cookie : '', 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    expect((await put(saved, false)).status).toBe(401)
    expect(await get()).toMatchObject({ active, saved: null, pendingRestart: false, overrides: ['--port'] })
    expect((await put(active)).status).toBe(200)
    const response = await put(saved)
    expect(response.status).toBe(200)
    const result = await response.json() as StudioServerSettingsResponse
    expect(result).toMatchObject({ active, saved, pendingRestart: true })
    expect(result.startCommand).toContain(fixtureRoot)
    expect(result.startCommand).not.toMatch(/--port|--host|isolated-smoke-/)
    expect((await put({ ...saved, host: 'http://127.0.0.1' })).status).toBe(400)
    expect((await put({ ...saved, port: 65536 })).status).toBe(400)
    expect(await get()).toMatchObject({ active, saved, pendingRestart: true })
    const hub = await (await fetch(`${api}/execution-hub`, { headers: { cookie } })).json() as {
      connectionAddresses: { url: string }[]
    }
    expect(hub.connectionAddresses.map(({ url }) => url)).toEqual([`ws://127.0.0.1:${port}`])
    const next = spawnSync(process.execPath, [cliPath, '--root', fixtureRoot, '--print-token'], {
      env, encoding: 'utf8', timeout: 15_000, windowsHide: true,
    })
    expect(next.status).toBe(0)
    expect(next.stdout.includes(`http://[::1]:${saved.port}/?token=`)).toBe(true)
    const rebound = { host: '127.0.0.1', port: saved.port }
    expect((await put(rebound)).status).toBe(200)
    await stop()
    port = rebound.port
    await start([])
    const updated = await fetch(`http://127.0.0.1:${port}/api/server-settings`, { headers: { cookie } })
    expect(await updated.json()).toMatchObject({ active: rebound, saved: rebound, pendingRestart: false, overrides: [] })
  }, 45_000)

  it('returns platform info, overview, and catalog when authenticated', async () => {
    const headers = { cookie }
    const [platformRes, overviewRes, catalogRes] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/api/platform`, { headers }),
      fetch(`http://127.0.0.1:${port}/api/overview`, { headers }),
      fetch(`http://127.0.0.1:${port}/api/catalog`, { headers }),
    ])
    expect(platformRes.status).toBe(200)
    expect(overviewRes.status).toBe(200)
    expect(catalogRes.status).toBe(200)

    const platform = (await platformRes.json()) as PlatformInfoResponse
    const overview = (await overviewRes.json()) as OverviewResponse
    const catalog = (await catalogRes.json()) as CatalogResponse

    expect(platform.platform).toBeTruthy()
    expect(platform.runtime).toBeTruthy()
    expect(Array.isArray(overview.profiles)).toBe(true)
    expect(Array.isArray(catalog.providers.providers)).toBe(true)
  })
})
