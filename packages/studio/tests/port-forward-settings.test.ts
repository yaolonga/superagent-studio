import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  describeForwardSettings,
  forwardSettingsDefaults,
  readForwardSettings,
  resolveForwardSettings,
  saveForwardSettings,
} from '../src/server/services/port-forward-settings.js'
import { createPortForwarder } from '../src/server/services/port-forwarder.js'

const storage = vi.hoisted(() => ({ files: new Map<string, string>(), renameFails: false }))
vi.mock('../src/server/infra/runtime.js', () => ({
  IS_WIN_HOST: false,
  WSL_INFO: { available: false },
  rtReadText(path: string) {
    if (!storage.files.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    return storage.files.get(path)
  },
  rtWriteText(path: string, text: string) {
    storage.files.set(path, text)
  },
  rtRemoveFileSync(path: string) {
    storage.files.delete(path)
  },
  toHostPath(path: string) {
    return path
  },
}))
vi.mock('node:fs', () => ({
  renameSync(from: string, to: string) {
    if (storage.renameFails) throw new Error('写入冲突')
    storage.files.set(to, storage.files.get(from)!)
    storage.files.delete(from)
  },
}))

describe('Studio 端口转发配置', () => {
  const dir = '/isolated/config'
  const target = `${dir}/port-forward.json`
  const saved = { ...forwardSettingsDefaults, enabled: true, listenHost: '192.0.2.10' }
  beforeEach(() => {
    storage.files.clear()
    storage.renameFails = false
  })

  it('新运行根默认关闭，保存后可重新读取，并在下次启动解析使用', () => {
    expect(readForwardSettings(dir)).toEqual({ saved: null })
    expect(resolveForwardSettings(null, {})).toEqual({ config: null, overrides: [] })
    saveForwardSettings(dir, saved)
    const reread = readForwardSettings(dir)
    expect(reread).toEqual({ saved })
    expect(resolveForwardSettings(reread.saved, {})).toEqual({
      config: {
        listenHost: saved.listenHost,
        targetHost: saved.targetHost,
        startPort: saved.startPort,
        endPort: saved.endPort,
      },
      overrides: [],
    })
    expect(JSON.parse(storage.files.get(target)!)).toEqual(saved)
  })

  it('保留环境变量按字段覆盖，包括显式关闭，并报告覆盖来源', () => {
    expect(resolveForwardSettings(saved, { SUPERAGENT_MANAGER_PORT_FORWARD: '0' })).toEqual({
      config: null,
      overrides: ['SUPERAGENT_MANAGER_PORT_FORWARD'],
    })
    expect(
      resolveForwardSettings(saved, { SUPERAGENT_MANAGER_PORT_FORWARD_HOST: '192.0.2.20' }),
    ).toMatchObject({
      config: { listenHost: '192.0.2.20', startPort: saved.startPort },
      overrides: ['SUPERAGENT_MANAGER_PORT_FORWARD_HOST'],
    })
    expect(
      resolveForwardSettings(null, {
        SUPERAGENT_MANAGER_PORT_FORWARD: '1',
        SUPERAGENT_MANAGER_PORT_FORWARD_HOST: saved.listenHost,
      }).config,
    ).toMatchObject({ listenHost: saved.listenHost })
  })

  it.each([
    { listenHost: '' },
    { listenHost: '0.0.0.0' },
    { listenHost: '::' },
    { listenHost: '127.0.0.1' },
    { targetHost: '0.0.0.0' },
    { targetHost: '' },
    { targetHost: saved.listenHost },
    { startPort: 1023 },
    { startPort: 20000, endPort: 20128 },
    { startPort: 21000, endPort: 20000 },
    { enabled: 'true' },
    { startPort: '19830' },
  ])('拒绝无效配置且保留原配置 %o', (input) => {
    saveForwardSettings(dir, saved)
    expect(() => saveForwardSettings(dir, { ...saved, ...input })).toThrow()
    expect(readForwardSettings(dir).saved).toEqual(saved)
  })

  it('关闭时允许不填网卡，保存失败保留旧配置且移除临时文件', () => {
    saveForwardSettings(dir, forwardSettingsDefaults)
    storage.renameFails = true
    expect(() => saveForwardSettings(dir, saved)).toThrow('写入冲突')
    expect(readForwardSettings(dir).saved).toEqual(forwardSettingsDefaults)
    expect([...storage.files.keys()]).toEqual([target])
  })

  it('损坏文件原样保留并告警，缺省不会开启转发', () => {
    storage.files.set(target, '{invalid')
    const result = readForwardSettings(dir)
    expect(result).toMatchObject({ saved: null, warning: expect.stringContaining('port-forward.json') })
    expect(resolveForwardSettings(result.saved, {}).config).toBeNull()
    expect(storage.files.get(target)).toBe('{invalid')
  })

  it('区分保存与运行参数，保存不启动监听；关闭、修改与环境覆盖正确显示待重启', () => {
    const forwarder = createPortForwarder(saved)
    expect(describeForwardSettings({ saved }, null, undefined, {})).toMatchObject({
      active: null,
      activePorts: [],
      pendingRestart: true,
    })
    expect(describeForwardSettings({ saved }, forwarder, undefined, {})).toMatchObject({
      activePorts: [],
      pendingRestart: false,
    })
    expect(
      describeForwardSettings({ saved: { ...saved, enabled: false } }, forwarder, undefined, {})
        .pendingRestart,
    ).toBe(true)
    expect(
      describeForwardSettings({ saved: { ...saved, endPort: saved.endPort + 1 } }, forwarder, undefined, {})
        .pendingRestart,
    ).toBe(true)
    expect(
      describeForwardSettings({ saved }, null, '配置错误', { SUPERAGENT_MANAGER_PORT_FORWARD: 'invalid' }),
    ).toMatchObject({
      active: null,
      startupError: '配置错误',
      warning: expect.stringContaining('必须是'),
      overrides: ['SUPERAGENT_MANAGER_PORT_FORWARD'],
    })
  })
})
