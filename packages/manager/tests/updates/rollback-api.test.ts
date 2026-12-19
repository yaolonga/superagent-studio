import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ deploy: vi.fn(), repairOwnership: vi.fn() }))
vi.mock('../../src/server/services/updates/deployment.js', () => ({ deployBundle: mocks.deploy }))
vi.mock('../../src/server/infra/dsh-client.js', () => ({ readJson: vi.fn() }))
vi.mock('../../src/server/infra/exec.js', () => ({
  PATHS: { root: '/isolated', state: '/isolated/state', node: '/isolated/node', dsh: '/isolated/dsh' },
  getProxyConfig: () => ({ effective: null }), proxyEnv: () => ({}),
  run: async (command: string, args: string[]) => {
    if (command === 'test' && args[0] === '-L') return { ok: false, code: 1, stdout: '', stderr: '' }
    return { ok: true, code: 0, stdout: command === 'realpath' ? args.at(-1)! : '0.2.1', stderr: '' }
  },
}))
vi.mock('../../src/server/infra/runtime.js', () => ({
  rtExists: () => true,
  rtReadJson: (path: string) => path.endsWith('superagent-update.json')
    ? { previousCommit: 'a'.repeat(40), previousTag: 'v1', currentTag: 'v2' }
    : { version: '0.2.1', engines: { dsh: '^0.2.1' } },
  rtWriteText: vi.fn(),
  rtEnsureWslRepositoryOwnership: mocks.repairOwnership,
}))
vi.mock('../../src/server/services/profile.js', () => ({ overview: async () => ({ profiles: [] }) }))

import { rollbackSuperagent } from '../../src/server/services/updates.js'

beforeEach(() => { mocks.deploy.mockReset(); mocks.repairOwnership.mockReset() })

describe('回滚 API 的失败契约', () => {
  it('恢复失败继续抛错，避免既有客户端把 HTTP 成功当成已回滚；失败后释放操作锁', async () => {
    mocks.deploy.mockResolvedValueOnce({ ok: false, error: '恢复未完成：旧版本备份保留在 /isolated/backup' })
    await expect(rollbackSuperagent()).rejects.toThrow('恢复未完成：旧版本备份保留在 /isolated/backup')
    mocks.deploy.mockResolvedValueOnce({ ok: true, needRestart: true, runningProfiles: [], to: 'v1' })
    await expect(rollbackSuperagent()).resolves.toMatchObject({ ok: true, to: 'v1' })
    expect(mocks.deploy).toHaveBeenLastCalledWith(expect.objectContaining({
      targetCommit: 'a'.repeat(40), targetLabel: 'v1', targetStateTag: 'v1', currentTag: 'v2', forceRestart: true,
    }), expect.any(Object))
    expect(mocks.repairOwnership).toHaveBeenCalledTimes(2)
    expect(mocks.repairOwnership).toHaveBeenCalledWith('/isolated', '/isolated/bundles/dsh-superagent')
  })
})
