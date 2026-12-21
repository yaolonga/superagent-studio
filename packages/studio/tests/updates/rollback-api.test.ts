import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ run: vi.fn(), fetch: vi.fn(), readJson: vi.fn(), writeText: vi.fn() }))
vi.mock('../../src/server/infra/dsh-client.js', () => ({ readJson: mocks.readJson }))
vi.mock('../../src/server/infra/exec.js', () => ({
  PATHS: { root: '/isolated', state: '/isolated/state', configFile: '/isolated/config.json', bin: '/isolated/bin', dsh: '/isolated/dsh' },
  getProxyConfig: () => ({ effective: null }), proxyEnv: () => ({}), run: mocks.run,
}))
vi.mock('../../src/server/infra/runtime.js', () => ({ rtReadJson: mocks.readJson, rtWriteText: mocks.writeText }))

import { STUDIO_UPDATE_REQUIRED, rollbackSuperagent } from '../../src/server/services/updates.js'

beforeEach(() => {
  mocks.run.mockReset()
  mocks.fetch.mockReset()
  mocks.readJson.mockReset()
  mocks.writeText.mockReset()
  vi.stubGlobal('fetch', mocks.fetch)
})

afterEach(() => vi.unstubAllGlobals())

describe('独立插件回滚 API 的拒绝契约', () => {
  it('总是返回 STUDIO_UPDATE_REQUIRED，不读取或改写旧回滚状态', async () => {
    await expect(rollbackSuperagent()).rejects.toMatchObject({ code: STUDIO_UPDATE_REQUIRED })
    expect(STUDIO_UPDATE_REQUIRED).toBe('STUDIO_UPDATE_REQUIRED')
    expect(mocks.run).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.readJson).not.toHaveBeenCalled()
    expect(mocks.writeText).not.toHaveBeenCalled()
  })
})
