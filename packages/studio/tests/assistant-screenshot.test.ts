import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  captureStudioPageScreenshot,
  configureScreenshotContext,
  findHeadlessBrowserExecutable,
  isVisionCapableModel,
  normalizeStudioScreenshotRoute,
  readScreenshotFile,
} from '../src/server/services/assistant/screenshot.js'

const tempDirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  while (servers.length) {
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()))
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('headless studio screenshot service', () => {
  it('allows only Studio hash routes and blocks external URLs', () => {
    expect(normalizeStudioScreenshotRoute('#/g/projects')).toBe('#/g/projects')
    expect(normalizeStudioScreenshotRoute('/g/models')).toBe('#/g/models')
    expect(normalizeStudioScreenshotRoute('p/demo/config?tab=messages')).toBe('#/p/demo/config?tab=messages')
    expect(normalizeStudioScreenshotRoute(undefined, '#/g/doctor')).toBe('#/g/doctor')
    expect(normalizeStudioScreenshotRoute(undefined, undefined)).toBe('#/g/projects')
    expect(() => normalizeStudioScreenshotRoute('https://evil.example')).toThrow(/禁止/)
    expect(() => normalizeStudioScreenshotRoute('http://127.0.0.1:9999/secret')).toThrow(/禁止/)
    expect(() => normalizeStudioScreenshotRoute('javascript:alert(1)')).toThrow(/禁止/)
    expect(() => normalizeStudioScreenshotRoute('#/bad space')).toThrow(/非法/)
  })

  it('detects vision capability and rejects unsafe screenshot ids', () => {
    expect(isVisionCapableModel('gemini-2.5-flash')).toBe(true)
    expect(isVisionCapableModel('gpt-4o-mini')).toBe(true)
    expect(isVisionCapableModel('claude-sonnet-4')).toBe(true)
    expect(isVisionCapableModel('deepseek-chat')).toBe(false)
    expect(isVisionCapableModel('deepseek-reasoner')).toBe(false)

    expect(readScreenshotFile('../secret')).toBeNull()
    expect(readScreenshotFile('not_a_shot_id')).toBeNull()
  })

  it('captures a real PNG over CDP using HttpOnly cookie auth without leaking token in URL', async () => {
    const browser = findHeadlessBrowserExecutable()
    if (!browser) return

    let receivedCookie = ''
    let receivedUrl = ''
    const server = createServer((req, res) => {
      receivedCookie = req.headers.cookie || ''
      receivedUrl = req.url || ''
      if (!receivedCookie.includes('pm-token=unit-test-token')) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('unauthorized')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><body style="font-family:sans-serif;padding:24px"><h1>Studio Test</h1><input type="password" value="secret123" /></body></html>')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const dir = mkdtempSync(join(tmpdir(), 'studio-shot-test-'))
    tempDirs.push(dir)

    configureScreenshotContext({
      getBaseUrl: () => `http://127.0.0.1:${addr.port}`,
      getToken: () => 'unit-test-token',
    })

    const result = await captureStudioPageScreenshot({
      route: '#/g/projects',
      width: 1024,
      height: 640,
      waitMs: 300,
      baseDir: dir,
      useRuntimeStorage: false,
    })

    expect(receivedCookie).toContain('pm-token=unit-test-token')
    expect(receivedUrl).not.toContain('unit-test-token')
    expect(result.meta.route).toBe('#/g/projects')
    expect(result.meta.size).toBeGreaterThan(500)
    const buf = readScreenshotFile(result.meta.id, { baseDir: dir, useRuntimeStorage: false })
    expect(buf).not.toBeNull()
    expect(buf!.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  }, 30_000)
})
