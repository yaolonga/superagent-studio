import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  describeServerSettings,
  readServerSettings,
  resolveServerSettings,
  saveServerSettings,
} from '../src/server/services/server-settings.js'
import { formatServerAddress, localServerUrl } from '../src/shared/server-address.js'

const storage = vi.hoisted(() => ({ files: new Map<string, string>(), renameFails: false }))
vi.mock('../src/server/infra/runtime.js', () => ({
  IS_WIN_HOST: false,
  WSL_INFO: { available: false },
  rtReadText(path: string) {
    if (!storage.files.has(path)) throw Object.assign(new Error('file missing'), { code: 'ENOENT' })
    return storage.files.get(path)
  },
  rtWriteText(path: string, text: string) { storage.files.set(path, text) },
  rtRemoveFileSync(path: string) { storage.files.delete(path) },
  toHostPath(path: string) { return path },
}))
vi.mock('node:fs', () => ({
  renameSync(from: string, to: string) {
    if (storage.renameFails) throw new Error('写入冲突')
    storage.files.set(to, storage.files.get(from)!)
    storage.files.delete(from)
  },
}))

describe('Manager 服务器配置', () => {
  const dir = '/isolated/config'
  const target = `${dir}/server.json`
  const saved = { host: '0.0.0.0', port: 4300 }
  beforeEach(() => {
    storage.files.clear()
    storage.renameFails = false
  })

  it('缺省只监听本机，临时指定地址也不会产生未保存的重启任务', () => {
    const initial = readServerSettings(dir)
    expect(initial).toEqual({ saved: null })
    expect(resolveServerSettings({}, {}, null)).toEqual({ host: '127.0.0.1', port: 3090, overrides: [] })
    expect(describeServerSettings(saved, initial, 'start', '--host,--port')).toMatchObject({
      saved: null,
      pendingRestart: false,
      overrides: ['--host', '--port'],
    })
  })

  it('命令行、环境变量、配置文件按字段覆盖，提示所有会影响重启的来源', () => {
    expect(resolveServerSettings({ port: '4490' }, { HOST: 'localhost', PORT: '3300' }, saved)).toEqual({
      host: 'localhost', port: 4490, overrides: ['--port', 'HOST', 'PORT'],
    })
    expect(resolveServerSettings({ host: '::1' }, { PORT: ' ' }, saved)).toEqual({
      host: '::1', port: saved.port, overrides: ['--host'],
    })
    expect(resolveServerSettings({}, {}, saved)).toMatchObject(saved)
  })

  it('保存失败时保留原文件，清理本次临时文件', () => {
    saveServerSettings(dir, saved)
    storage.renameFails = true
    expect(() => saveServerSettings(dir, { ...saved, port: 5000 })).toThrow('写入冲突')
    expect(readServerSettings(dir).saved).toEqual(saved)
    expect([...storage.files.keys()]).toEqual([target])
  })

  it('损坏的配置会明确告警，保留原始文本以便用户恢复', () => {
    storage.files.set(target, '{bad-json')
    expect(readServerSettings(dir)).toMatchObject({ saved: null, warning: expect.stringContaining('server.json') })
    expect(storage.files.get(target)).toBe('{bad-json')
    expect(readServerSettings('/another/config')).toEqual({ saved: null })
  })

  it('规范化 IPv6 通配地址，管理台访问链接使用本机回环地址', () => {
    const { saved: listener } = saveServerSettings(dir, { host: '0:0:0:0:0:0:0:0', port: 5010 })
    expect(formatServerAddress(listener!)).toBe('[::]:5010')
    expect(localServerUrl(listener!)).toBe('http://[::1]:5010')
    expect(localServerUrl(saved)).toBe('http://127.0.0.1:4300')
  })

  it.each(['', '  ', 'https://host', '127.0.0.1:3090', '999.999.99.9', 'host/a', 'user@host', 'a b'])
    ('拒绝无效监听地址 %s', (host) => {
      expect(() => saveServerSettings(dir, { host, port: saved.port })).toThrow('监听地址')
      expect(storage.files.size).toBe(0)
    })

  it.each([0, 1023, 65536, 1234.5, '3090', null])('拒绝无效端口 %s', (port) => {
    expect(() => saveServerSettings(dir, { host: 'localhost', port })).toThrow('监听端口')
  })
})
