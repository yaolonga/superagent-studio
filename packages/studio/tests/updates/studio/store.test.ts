import { vi } from 'vitest'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) }
})

import * as fs from 'node:fs'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createStudioStore } from '../../../src/server/services/updates/studio/store.js'

const roots: string[] = []

function store() {
  const root = mkdtempSync(join(tmpdir(), 'manager-lock-store-test-'))
  roots.push(root)
  return createStudioStore(root)
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Manager 安装锁故障清理', () => {
  it('锁文件写入失败时关闭并删除本次创建的文件，下一次可以加锁', () => {
    const s = store()
    const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw new Error('模拟锁写入失败')
    })

    expect(() => s.acquireLock('first')).toThrow('模拟锁写入失败')
    expect(existsSync(join(s.root, 'install.lock'))).toBe(false)
    expect(write).toHaveBeenCalledTimes(1)

    const release = s.acquireLock('second')
    expect(existsSync(join(s.root, 'install.lock'))).toBe(true)
    release()
    expect(existsSync(join(s.root, 'install.lock'))).toBe(false)
  })

  it('活跃锁冲突时不删除原锁，也不绕过持有者', () => {
    const s = store()
    const lockFile = join(s.root, 'install.lock')
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, jobId: 'active' }))

    expect(() => s.acquireLock('next')).toThrow('正在下载或验证')
    expect(readLock(lockFile)).toEqual({ pid: process.pid, jobId: 'active' })
  })
})

function readLock(path: string): { pid: number; jobId: string } {
  return JSON.parse(fs.readFileSync(path, 'utf8')) as { pid: number; jobId: string }
}
