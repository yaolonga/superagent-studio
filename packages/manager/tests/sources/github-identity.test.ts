import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checkRepositoryAccess } from '../../src/server/services/identity.js'

const run = vi.hoisted(() => vi.fn(async (cli: string, args: string[]) => {
  const named = cli === '/isolated/bin/gh-agent-work'
  const stdout = args[0] === 'auth' ? `account ${named ? 'work-bot' : 'default-bot'}` : String(named)
  return { ok: true, stdout, stderr: '' }
}))

vi.mock('../../src/server/infra/dsh-client.js', () => ({}))
vi.mock('../../src/server/infra/exec.js', () => ({
  PATHS: { bin: '/isolated/bin', state: '/isolated/state', configDir: '/isolated/config', dataDir: '/isolated/data' },
  proxyEnv: () => ({}),
  run,
}))
vi.mock('../../src/server/infra/runtime.js', () => ({
  RUNTIME_HOME: '/isolated',
  rtReadJson: (path: string) => path.endsWith('/github-identities.json') ? [{ id: 'work', label: '项目机器人' }] : null,
  rtExists: (path: string) => ['/isolated/bin/gh-agent', '/isolated/bin/gh-agent-work'].includes(path),
}))

describe('GitHub 仓库权限与机器人身份', () => {
  beforeEach(() => { run.mockClear() })

  it.each([
    { identityRef: 'work', user: 'work-bot', canPush: true, cli: 'gh-agent-work' },
    { identityRef: undefined, user: 'default-bot', canPush: false, cli: 'gh-agent' },
  ])('使用 $user 同时确认授权账号和仓库写权限', async ({ identityRef, user, canPush, cli }) => {
    const result = await checkRepositoryAccess({ provider: 'github', repo: 'team/app', identityRef })
    expect(result).toMatchObject({ ok: canPush, canPush, user })
    expect(run.mock.calls.map(([command]) => command)).toEqual([`/isolated/bin/${cli}`, `/isolated/bin/${cli}`])
  })

  it('指定的命名机器人不可用时不借用默认账号', async () => {
    const result = await checkRepositoryAccess({ provider: 'github', repo: 'team/app', identityRef: 'missing' })
    expect(result).toMatchObject({ ok: false, canPush: false, user: null })
    expect(run).not.toHaveBeenCalled()
  })
})
