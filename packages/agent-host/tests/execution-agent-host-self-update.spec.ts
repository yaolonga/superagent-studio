import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_HOST_PACKAGE, checkAgentHostUpdate, clearSelfUpdateCache, installAgentHostUpdate } from '../src/remote/management/self-update.ts'
import { startAgentHostWeb } from '../src/remote/management/web.ts'

beforeEach(() => {
  clearSelfUpdateCache()
})

describe('agent-host self-update', () => {
  it('detects available updates, up-to-date, unpublished 404, and network errors cleanly', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ version: '0.3.0' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ version: '0.2.0' }), { status: 200 }))
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockRejectedValueOnce(new Error('offline'))

    const newer = await checkAgentHostUpdate({ currentVersion: '0.2.0', registry: 'https://registry.example.test', fetchImpl: fetchMock, refresh: true })
    expect(newer).toMatchObject({ packageName: AGENT_HOST_PACKAGE, current: '0.2.0', latest: '0.3.0', updateAvailable: true, status: 'update-available' })

    const same = await checkAgentHostUpdate({ currentVersion: '0.2.0', registry: 'https://registry.example.test', fetchImpl: fetchMock, refresh: true })
    expect(same).toMatchObject({ current: '0.2.0', latest: '0.2.0', updateAvailable: false, status: 'up-to-date' })

    const unpublished = await checkAgentHostUpdate({ currentVersion: '0.2.0', registry: 'https://registry.example.test', fetchImpl: fetchMock, refresh: true })
    expect(unpublished).toMatchObject({ updateAvailable: false, status: 'unpublished' })

    const offline = await checkAgentHostUpdate({ currentVersion: '0.2.0', registry: 'https://registry.example.test', fetchImpl: fetchMock, refresh: true })
    expect(offline).toMatchObject({ updateAvailable: false, status: 'unavailable', error: 'offline' })
  })

  it('guards against active tasks, downgrades, and invalid versions before running npm', async () => {
    const runNpm = vi.fn(async () => ({ ok: true, code: 0, stdout: '', stderr: '' }))
    await expect(installAgentHostUpdate({
      currentVersion: '0.2.0', targetVersion: '0.2.1', activeCount: 2, registry: 'https://registry.example.test', runNpm,
    })).rejects.toThrow('2 个运行中的任务')
    await expect(installAgentHostUpdate({
      currentVersion: '0.2.0', targetVersion: '0.1.9', registry: 'https://registry.example.test', runNpm,
    })).rejects.toThrow('不支持降级')
    await expect(installAgentHostUpdate({
      currentVersion: '0.2.0', targetVersion: '0.2.1-beta.1', registry: 'https://registry.example.test', runNpm,
    })).rejects.toThrow('正式语义版本')
    expect(runNpm).not.toHaveBeenCalled()
  })

  it('installs the target semver version globally and schedules restart', async () => {
    const calls: string[][] = []
    const restarted = vi.fn()
    const result = await installAgentHostUpdate({
      currentVersion: '0.2.0',
      targetVersion: '0.2.5',
      registry: 'https://registry.npmmirror.com',
      runNpm: async args => { calls.push([...args]); return { ok: true, code: 0, stdout: 'added 1 package', stderr: '' } },
      scheduleRestart: restarted,
    })
    expect(calls).toEqual([['install', '--global', '@superagent-studio/agent-host@0.2.5', '--registry', 'https://registry.npmmirror.com']])
    expect(result).toMatchObject({ ok: true, from: '0.2.0', to: '0.2.5', restarting: true })
    await vi.waitFor(() => expect(restarted).toHaveBeenCalledTimes(1))
  })

  it('exposes same-origin /api/self-update GET and POST routes on AgentHost Web UI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-host-self-update-'))
    const configPath = join(dir, 'config.json')
    const server = startAgentHostWeb(configPath, { host: '127.0.0.1', port: 0 }, {
      start: async () => {},
      restart: async () => {},
      stop: async () => {},
      afterStop: () => {},
      executionError: () => undefined,
      checkSelfUpdate: async refresh => ({
        packageName: AGENT_HOST_PACKAGE,
        current: '0.2.0',
        latest: refresh ? '0.2.9' : '0.2.8',
        updateAvailable: true,
        checkedAt: '2026-12-19T00:00:00.000Z',
        status: 'update-available',
      }),
      selfUpdate: async input => ({
        ok: true,
        packageName: AGENT_HOST_PACKAGE,
        from: '0.2.0',
        to: input.version ?? '0.2.9',
        restarting: true,
        message: '已更新，正在重启',
      }),
    })
    try {
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected loopback address')
      const base = `http://127.0.0.1:${address.port}`
      const getRes = await fetch(`${base}/api/self-update?refresh=1`)
      expect(getRes.status).toBe(200)
      expect(await getRes.json()).toMatchObject({ current: '0.2.0', latest: '0.2.9', updateAvailable: true })

      const postRes = await fetch(`${base}/api/self-update`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: '0.2.9' }),
      })
      expect(postRes.status).toBe(200)
      expect(await postRes.json()).toMatchObject({ ok: true, to: '0.2.9', restarting: true })

      const crossOrigin = await fetch(`${base}/api/self-update`, {
        method: 'POST',
        headers: { origin: 'https://evil.invalid', 'content-type': 'application/json' },
        body: JSON.stringify({ version: '0.2.9' }),
      })
      expect(crossOrigin.status).toBe(403)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
