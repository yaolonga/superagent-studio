import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  IS_WIN_HOST,
  RUNTIME_HOME,
  WSL_INFO,
  rtExists,
  rtIsSymlink,
  rtMkdir,
  rtReadLink,
  rtRemoveTree,
  rtSymlink,
  rtWriteText,
  stripWslProxyNotice,
  toHostPath,
} from '../src/server/infra/runtime'

describe('RuntimeAdapter', () => {
  it('resolves a non-empty POSIX RUNTIME_HOME', () => {
    expect(RUNTIME_HOME).toBeTruthy()
    if (IS_WIN_HOST) {
      expect(RUNTIME_HOME.startsWith('/')).toBe(true)
    }
  })

  it('maps POSIX runtime paths to host paths correctly', () => {
    const sample = '/home/demo/.superagent-studio/config/config.json'
    const mapped = toHostPath(sample)
    if (IS_WIN_HOST && WSL_INFO.available && WSL_INFO.distro) {
      expect(mapped).toBe(
        `\\\\wsl.localhost\\${WSL_INFO.distro}\\home\\demo\\.superagent-studio\\config\\config.json`,
      )
    } else {
      expect(mapped).toBe(sample)
    }
  })

  it('leaves already-Windows paths untouched', () => {
    const winPath = 'H:\\workspace\\superagent-studio'
    expect(toHostPath(winPath)).toBe(winPath)
  })

  it('removes only the UTF-16LE WSL proxy notice, preserving the UTF-8 installer failure', () => {
    const warning = Buffer.from('wsl: 检测到 localhost 代理。NAT 模式下的 WSL 不支持 localhost 代理。\r\n', 'utf16le')
    const failure = '请先停止运行中或已启用自动恢复的 Profile：alpha\n'
    const raw = Buffer.concat([warning, Buffer.from(failure)]).toString('utf8')
    expect(stripWslProxyNotice(raw)).toBe(failure)
    expect(stripWslProxyNotice('wsl: distro not found\n')).toBe('wsl: distro not found\n')
  })

  it('removes nested directories created via 9P/host even when WSL ownership differs', async () => {
    const target =
      IS_WIN_HOST && WSL_INFO.available
        ? `/tmp/superagent-studio-rt-test-${process.pid}-${Date.now()}`
        : join(tmpdir(), `superagent-studio-rt-test-${process.pid}-${Date.now()}`)
    try {
      rtMkdir(target)
      rtWriteText(`${target}/sub/file.txt`, 'hello\n', 0o644)
      expect(rtExists(`${target}/sub/file.txt`)).toBe(true)

      await rtRemoveTree(target)
      expect(rtExists(target)).toBe(false)
    } finally {
      try {
        rmSync(toHostPath(target), { recursive: true, force: true })
      } catch {
        /* already removed */
      }
    }
  })

  it('creates writable directories, files, and symlinks under detected WSL user', async () => {
    const base =
      IS_WIN_HOST && WSL_INFO.available
        ? `/tmp/superagent-studio-symlink-test-${process.pid}-${Date.now()}`
        : join(tmpdir(), `superagent-studio-symlink-test-${process.pid}-${Date.now()}`)
    const srcDir = `${base}/src-skill`
    const linkDir = `${base}/profile/skills/my-skill`
    try {
      rtMkdir(srcDir)
      rtWriteText(`${srcDir}/SKILL.md`, '# demo\n', 0o644)
      rtSymlink(srcDir, linkDir)
      expect(rtIsSymlink(linkDir)).toBe(true)
      if (IS_WIN_HOST && WSL_INFO.available) {
        expect(rtReadLink(linkDir)).toBe(srcDir)
      }
    } finally {
      await rtRemoveTree(base)
    }
  })
})
