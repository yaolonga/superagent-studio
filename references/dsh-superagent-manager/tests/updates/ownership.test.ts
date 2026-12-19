import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  IS_WIN_HOST, WSL_INFO, rtEnsureWslRepositoryOwnership, rtExec, rtExists, rtReadJson, rtWriteText,
} from '../../src/server/infra/runtime.js'
import { deployBundle } from '../../src/server/services/updates/deployment.js'
import { createBundleRunner, ensureBundleWritable } from '../../src/server/services/updates/repository.js'

const enabled = IS_WIN_HOST && WSL_INFO.available && Boolean(WSL_INFO.user && WSL_INFO.user !== 'root')

function asRoot(script: string, ...args: string[]): string {
  return execFileSync('wsl.exe', ['-d', WSL_INFO.distro!, '-u', 'root', '--', 'python3', '-c', script, ...args], {
    encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

const SETUP = `
import os, pwd, sys
root, user, mode = sys.argv[1:]
repository = root + '/bundles/dsh-superagent'
for name in ['.git/objects', '.git/refs', 'src/core', 'lib', '.artifacts']:
    os.makedirs(repository + '/' + name, mode=0o755)
for name in ['src/core/file.ts', 'lib/index.js', '.artifacts/profile.log']:
    with open(repository + '/' + name, 'w') as stream:
        stream.write('original')
with open(root + '/outside', 'w') as stream:
    stream.write('outside')
os.symlink(root + '/outside', repository + '/outside-link')
os.link(root + '/outside', repository + '/hardlink')
account = pwd.getpwnam(user)
with open(repository + '/user-file', 'w') as stream:
    stream.write('existing user')
os.chown(repository + '/user-file', account.pw_uid, account.pw_gid)
if mode == 'git-link':
    os.rename(repository + '/.git', root + '/outside-git')
    os.symlink(root + '/outside-git', repository + '/.git')
elif mode == 'git-file':
    os.rename(repository + '/.git', root + '/outside-git')
    with open(repository + '/.git', 'w') as stream:
        stream.write('gitdir: ' + root + '/outside-git')
elif mode == 'parent-link':
    os.rename(root + '/bundles', root + '/other-bundles')
    os.symlink(root + '/other-bundles', root + '/bundles')
`

function fixture(mode = 'normal') {
  const root = `/tmp/dsh-sam-ownership-test-${randomUUID()}`
  const repository = `${root}/bundles/dsh-superagent`
  asRoot(SETUP, root, WSL_INFO.user!, mode)
  return {
    root, repository,
    inspect: () => JSON.parse(asRoot(`
import json, os, sys
root, repository = sys.argv[1:]
paths = [root, root + '/bundles', root + '/outside', repository,
         repository + '/.git', repository + '/.git/objects', repository + '/.git/refs',
         repository + '/src/core', repository + '/src/core/file.ts', repository + '/lib/index.js',
         repository + '/outside-link', repository + '/hardlink', repository + '/user-file',
         repository + '/.artifacts/profile.log']
print(json.dumps({path: {'uid': os.lstat(path).st_uid, 'gid': os.lstat(path).st_gid,
                         'mode': os.lstat(path).st_mode & 0o777} for path in paths if os.path.lexists(path)}))
`, root, repository)) as Record<string, { uid: number; gid: number; mode: number }>,
    cleanup: () => asRoot(`
import os, re, shutil, sys
root = sys.argv[1]
if (os.path.dirname(root) != '/tmp' or not re.fullmatch(r'dsh-sam-ownership-test-[a-f0-9-]{36}', os.path.basename(root))
    or os.path.realpath(root) != root):
    raise RuntimeError('TEMP cleanup path is outside the fixture')
shutil.rmtree(root)
`, root),
  }
}

describe.runIf(enabled)('WSL TEMP 中真实仓库所有权修复', () => {
  it('修复源码、Git 和构建目录，保留外部链接目标、硬链接共享文件及活跃日志', async () => {
    const tree = fixture()
    try {
      const uid = Number((await rtExec('id', ['-u'])).stdout)
      const gid = Number((await rtExec('id', ['-g'])).stdout)
      expect(tree.inspect()[tree.repository].uid).toBe(0)
      await rtEnsureWslRepositoryOwnership(tree.root, tree.repository)
      await rtEnsureWslRepositoryOwnership(tree.root, tree.repository)
      const after = tree.inspect()
      for (const name of ['', '/.git', '/.git/objects', '/.git/refs', '/src/core', '/src/core/file.ts', '/lib/index.js', '/user-file']) {
        expect(after[`${tree.repository}${name}`]).toMatchObject({ uid, gid })
      }
      for (const path of [tree.root, `${tree.root}/bundles`, `${tree.root}/outside`, `${tree.repository}/hardlink`, `${tree.repository}/.artifacts/profile.log`]) {
        expect(after[path].uid).toBe(0)
      }
      expect(after[`${tree.repository}/src/core`].mode).toBe(0o755)
      expect(after[`${tree.repository}/src/core/file.ts`].mode).toBe(0o644)
      expect((await rtExec('test', ['-w', `${tree.repository}/src/core/file.ts`])).ok).toBe(true)
      expect((await rtExec('cat', [`${tree.repository}/src/core/file.ts`])).stdout).toBe('original')
      expect((await rtExec('readlink', [`${tree.repository}/outside-link`])).stdout).toBe(`${tree.root}/outside`)
    } finally {
      tree.cleanup()
    }
  }, 30_000)

  it.each(['git-link', 'git-file', 'parent-link'])('拒绝 %s，不修复链接指向的其他目录', async mode => {
    const tree = fixture(mode)
    try {
      await expect(rtEnsureWslRepositoryOwnership(tree.root, tree.repository)).rejects.toThrow('修复插件仓库权限失败')
      expect(tree.inspect()[`${tree.repository}/src/core/file.ts`].uid).toBe(0)
    } finally {
      tree.cleanup()
    }
  }, 30_000)

  it('拒绝整个运行目录和运行目录以外的路径', async () => {
    await expect(rtEnsureWslRepositoryOwnership('/tmp/example', '/tmp/example')).rejects.toThrow('路径越界')
    await expect(rtEnsureWslRepositoryOwnership('/tmp/example', '/tmp/example-other/repository')).rejects.toThrow('路径越界')
  })

  it('root 所有的真实 Git 仓库经预检修复后，正常用户可完成更新和状态持久化', async () => {
    const tree = fixture()
    try {
      const commits = JSON.parse(asRoot(`
import json, os, pwd, subprocess, sys
root, repository, user = sys.argv[1:]
def git(*args):
    return subprocess.check_output(['git', '-c', 'init.defaultBranch=deploy', '-c', 'user.name=OwnershipTest',
        '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
        '-C', repository, *args], text=True).strip()
git('init', '--quiet')
os.makedirs(repository + '/node_modules')
os.makedirs(repository + '/docs')
os.makedirs(root + '/state')
account = pwd.getpwnam(user)
for path in [root, root + '/bundles', root + '/state']:
    os.chown(path, account.pw_uid, account.pw_gid)
for name, text in [('package.json', '{"version":"1.0.0"}'), ('.gitignore', 'lib/\\nnode_modules/\\n.artifacts/\\n'),
                   ('docs/version.md', 'before')]:
    with open(repository + '/' + name, 'w') as stream:
        stream.write(text)
git('add', '--all')
git('commit', '--quiet', '-m', 'before')
before = git('rev-parse', 'HEAD')
with open(repository + '/docs/version.md', 'w') as stream:
    stream.write('after')
git('add', '--all')
git('commit', '--quiet', '-m', 'after')
target = git('rev-parse', 'HEAD')
git('checkout', '--quiet', '--detach', before)
print(json.dumps({'before': before, 'target': target}))
`, tree.root, tree.repository, WSL_INFO.user!)) as { before: string; target: string }
      const before = await rtExec('git', ['-C', tree.repository, 'status', '--porcelain'], { env: { LC_ALL: 'C' } })
      expect(before.ok).toBe(false)
      expect(before.stderr).toContain('dubious ownership')
      const run = createBundleRunner(tree.repository, (command, args, timeout) => rtExec(command, args, { timeout }))
      await ensureBundleWritable(tree.repository, {
        exists: rtExists, run, repairOwnership: rtEnsureWslRepositoryOwnership,
      })
      const stateFile = `${tree.root}/state/superagent-update.json`
      const result = await deployBundle({
        bundleDir: tree.repository, stateFile, targetCommit: commits.target, targetLabel: 'test-target', dshVersion: null,
      }, {
        exists: rtExists, run, writeText: rtWriteText,
        pnpm: async () => { throw new Error('文档更新不应调用安装或构建') },
      })
      expect(result).toMatchObject({ ok: true, installed: false, built: false })
      expect(rtReadJson(stateFile)).toMatchObject({ previousCommit: commits.before, currentCommit: commits.target })
      expect((await run('git', ['-C', tree.repository, 'rev-parse', 'HEAD'])).stdout).toBe(commits.target)
      const after = await rtExec('git', ['-C', tree.repository, 'status', '--porcelain'])
      expect(after).toMatchObject({ ok: true, stdout: '' })
    } finally {
      tree.cleanup()
    }
  }, 30_000)
})
