import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { defaultCredentialPaths, repositoryCredentialPaths, guardAllowPaths, guardDecision } from '../src/app/guard.ts'

const ENV = { HOME: '/home/op', DSH_HOME: '/home/op/.dsh' }
const STATE_DIR = '/home/op/.dsh/state/superagent'
const WORKTREE = `${STATE_DIR}/work/fix-login-abc123def456`

function baseCfg(overrides: Partial<Parameters<typeof guardDecision>[1]> = {}) {
  return {
    protectedPaths: [STATE_DIR],
    allowPaths: guardAllowPaths({ executor: { directory: '' } }, STATE_DIR, path.posix),
    credentialPaths: defaultCredentialPaths(ENV, path.posix),
    blockedCommands: ['curl', 'gh'],
    env: ENV,
    pathImpl: path.posix,
    ...overrides,
  }
}

describe('guardDecision', () => {
  it('blocks credential-export commands for workers, orchestrators and nested shell calls', () => {
    const denied = [
      "printf 'protocol=https\\nhost=git.example.com\\n\\n' | git credential fill",
      'git -C repo credential fill', 'git --no-pager credential fill',
      'git-credential-forge get', '/usr/lib/git-core/git-credential-store get',
      "sh -c 'git credential fill'", 'git cre"dential" fill', 'g\\it credential fill',
      'gh auth token', 'gh auth git-credential get', 'gh auth status --show-token',
      '& "C:\\Program Files\\Git\\cmd\\git.exe" credential fill',
    ]
    for (const role of ['worker', 'orchestrator'] as const) {
      for (const command of denied) {
        expect(guardDecision({ name: 'bash', arguments: { command, timeoutMs: 1000 }, role, cwd: WORKTREE }, baseCfg()), command).toContain('credentials')
      }
      for (const command of ['git fetch origin', 'git push origin HEAD', 'gh auth status', 'gitea-api GET user',
        'git commit -m "Fix credential handling"', 'git grep credential src', 'git log --grep credential',
        'git diff -- credential', 'echo "git credential fill"']) {
        expect(guardDecision({ name: 'bash', arguments: { command, timeoutMs: 1000 }, role, cwd: WORKTREE }, baseCfg()), command).toBeUndefined()
      }
    }
  })
  it('keeps repository helper credentials out of model reads while allowing the named API command', () => {
    const cfg = baseCfg({ credentialPaths: [...defaultCredentialPaths(ENV, path.posix), ...repositoryCredentialPaths(STATE_DIR, path.posix)] })
    for (const role of ['worker', 'orchestrator'] as const) {
      expect(guardDecision({ name: 'read', arguments: { path: `${STATE_DIR}/worker-bin/gitea-api` }, role, cwd: WORKTREE }, cfg)).toContain('credential')
      expect(guardDecision({ name: 'bash', arguments: { command: `cat ${STATE_DIR}/worker-bin/git-credential-forge`, timeoutMs: 1000 }, role, cwd: WORKTREE }, cfg)).toContain('credential')
      expect(guardDecision({ name: 'bash', arguments: { command: 'gitea-api GET repos/team/demo/pulls', timeoutMs: 1000 }, role, cwd: WORKTREE }, cfg)).toBeUndefined()
    }
  })
  it('blocks credential reads and writes across file tools, bash, globs, and recursive commands', () => {
    const cfg = baseCfg()
    expect(guardDecision({ name: 'read', arguments: { file_path: '/home/op/.dsh/.credentials.yaml' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('credential')
    expect(guardDecision({ name: 'read', arguments: { file_path: '~/.dsh/.env' }, role: 'orchestrator', cwd: STATE_DIR }, cfg))
      .toContain('credential')
    expect(guardDecision({ name: 'grep', arguments: { path: '/home/op/.dsh' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('credential')
    expect(guardDecision({ name: 'bash', arguments: { command: 'cat $DSH_HOME/.credentials.yaml' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('credential')
    expect(guardDecision({ name: 'bash', arguments: { command: 'cd ~/.dsh && cat .credentials.yaml' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('credential')
    expect(guardDecision({ name: 'bash', arguments: { command: 'rg sk- /home/op/.dsh' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('credential')
    expect(guardDecision({ name: 'bash', arguments: { command: 'cat /home/op/.dsh/.cred*' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('credential')
    // Benign .envrc in worktree is allowed.
    expect(guardDecision({ name: 'read', arguments: { file_path: `${WORKTREE}/.envrc` }, role: 'worker', cwd: WORKTREE }, cfg))
      .toBeUndefined()
  })

  it('protects stateDir while allowing writes inside the ticket execution root', () => {
    const cfg = baseCfg()
    expect(guardDecision({ name: 'write', arguments: { file_path: `${STATE_DIR}/orchestrator.sqlite`, content: 'x' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('State directory')
    expect(guardDecision({ name: 'edit', arguments: { path: `${STATE_DIR}/worker-bin/gh` }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('State directory')
    expect(guardDecision({ name: 'bash', arguments: { command: `sqlite3 ${STATE_DIR}/orchestrator.sqlite "delete from tickets"` }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('State directory')
    expect(guardDecision({ name: 'bash', arguments: { command: 'rm -f ../../orchestrator.sqlite' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('State directory')

    // Writes inside <stateDir>/work are allowed.
    expect(guardDecision({ name: 'write', arguments: { file_path: `${WORKTREE}/src/app.ts`, content: 'ok' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toBeUndefined()
    expect(guardDecision({ name: 'bash', arguments: { command: `echo ok > ${WORKTREE}/out.txt` }, role: 'worker', cwd: WORKTREE }, cfg))
      .toBeUndefined()
    // Read-only commands or /dev/null redirects are allowed.
    expect(guardDecision({ name: 'bash', arguments: { command: `ls -la ${STATE_DIR} 2>/dev/null` }, role: 'worker', cwd: WORKTREE }, cfg))
      .toBeUndefined()
  })

  it('enforces blockedCommands for workers even by absolute path, while preserving worker commands', () => {
    const cfg = baseCfg()
    expect(guardDecision({ name: 'bash', arguments: { command: '/usr/bin/curl https://example.com' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('curl is blocked')
    expect(guardDecision({ name: 'bash', arguments: { command: 'env curl -s https://example.com' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toContain('curl is blocked')
    // gh is in WORKER_COMMANDS so it is never blocked even if listed.
    expect(guardDecision({ name: 'bash', arguments: { command: 'gh issue view 1' }, role: 'worker', cwd: WORKTREE }, cfg))
      .toBeUndefined()
    // orchestrator is not restricted by worker blockedCommands.
    expect(guardDecision({ name: 'bash', arguments: { command: 'curl -s https://example.com', timeoutMs: 5000 }, role: 'orchestrator', cwd: STATE_DIR, }, { ...cfg, routed: true }))
      .toBeUndefined()
  })

  it('preserves orchestrator no-wait rules', () => {
    const cfg = baseCfg({ routed: false })
    expect(guardDecision({ name: 'bash', arguments: { command: 'sleep 5', timeoutMs: 10000 }, role: 'orchestrator', cwd: STATE_DIR }, cfg))
      .toContain('end the turn instead of waiting')
    expect(guardDecision({ name: 'bash', arguments: { command: 'gh pr checks 7 --watch' }, role: 'orchestrator', cwd: STATE_DIR }, cfg))
      .toContain('This shell waits up to 60 seconds by default')
  })
})

describe.each([
  { platform: 'POSIX', P: path.posix, state: '/audit/state', repo: '/audit/state/work/ticket', root: '/', ancestor: '/audit' },
  { platform: 'Windows', P: path.win32, state: 'C:\\Audit Space\\State', repo: 'C:\\Audit Space\\State\\work\\ticket', root: 'C:\\', ancestor: 'C:\\Audit Space' },
])('recursive credential ranges on $platform', ({ P, state, repo, root, ancestor }) => {
  const manifest = P.join(state, 'credentials', 'skill-env.json')
  const stateGlob = P.join(ancestor, `${P.basename(state).slice(0, 3)}*`)
  const cfg = { protectedPaths: [state], allowPaths: [P.join(state, 'work')], credentialPaths: [manifest],
    env: { HOME: '', DSH_HOME: '' }, pathImpl: P, routed: true }
  const guard = (name: string, args: Record<string, unknown>, cwd = state) =>
    guardDecision({ name, arguments: args, role: 'orchestrator', cwd }, cfg)

  it('blocks every ancestor for recursive tools, including omitted roots and wildcard roots', () => {
    for (const searchRoot of [state, ancestor, root, P.dirname(manifest), P.join(repo, '..', '..')]) {
      expect(guard('grep', { pattern: 'fake-token', path: searchRoot }), searchRoot).toContain('credential')
      expect(guard('grep', { pattern: 'fake-token', paths: [repo, searchRoot] }), searchRoot).toContain('credential')
    }
    expect(guard('grep', { pattern: 'fake-token' })).toContain('credential')
    expect(guard('grep', { pattern: 'fake-token', path: stateGlob })).toContain('credential')
    expect(guard('read', { file_path: manifest })).toContain('credential')
    expect(guard('read', { file_path: P.join(state, 'credentials', 'skill-*.json') })).toContain('credential')
  })

  it('blocks relative globs selecting descendants of a protected credential directory', () => {
    const pending = P.join(state, '.skill-env.json.pending')
    const pendingCfg = { ...cfg, credentialPaths: [manifest, pending] }
    const check = (name: string, args: Record<string, unknown>, cwd = state) =>
      guardDecision({ name, arguments: args, role: 'orchestrator', cwd }, pendingCfg)
    for (const relative of ['.skill-env.json.pending/*.tmp', '.skill-env.json.pending/**/*.tmp', '.*/**/*.tmp', '.*/*.tmp']) {
      for (const name of ['bash', 'pwsh', 'run_skill_command']) {
        expect.soft(check(name, { command: `cat ${relative}`, timeoutMs: 1000 }), `${name}: ${relative}`).toContain('credential')
        expect.soft(check(name, { command: `cat '${relative}'`, timeoutMs: 1000 }), `${name}: quoted ${relative}`).toContain('credential')
      }
      expect.soft(check('read', { path: relative }), relative).toContain('credential')
      if (P === path.win32) expect.soft(check('read', { file_path: relative.toUpperCase().replaceAll('/', '\\') }), relative).toContain('credential')
    }
    for (const name of ['bash', 'pwsh', 'run_skill_command']) {
      expect(check(name, { command: 'cat src/*.ts', timeoutMs: 1000 }, repo)).toBeUndefined()
      expect(check(name, { command: 'cat .other-pending/*.tmp', timeoutMs: 1000 })).toBeUndefined()
    }
    expect(check('read', { path: 'src/*.ts' }, repo)).toBeUndefined()
    expect(check('glob', { pattern: '**/*.ts', path: repo })).toBeUndefined()
  })

  it('blocks shell recursion through cwd, explicit ancestors, changed directories and workdir', () => {
    for (const name of ['bash', 'pwsh', 'run_skill_command']) {
      for (const command of ['rg fake-token', 'rg fake-token .', `rg fake-token "${ancestor}"`,
        `grep -R fake-token "${root}"`, `find "${ancestor}" -type f -exec cat {} +`,
        `cd "${ancestor}" && rg fake-token`, `rg fake-token "${stateGlob}"`]) {
        expect(guard(name, { command, timeoutMs: 1000 }), `${name}: ${command}`).toContain('credential')
      }
      expect(guard(name, { command: 'rg fake-token', workdir: ancestor, timeoutMs: 1000 }, repo)).toContain('credential')
      // Unknown options and shell composition cannot establish a narrower root than cwd.
      expect(guard(name, { command: `rg --pre cat fake-token "${repo}"`, timeoutMs: 1000 })).toContain('credential')
      expect(guard(name, { command: `rg fake-token "${repo}" | cat`, timeoutMs: 1000 })).toContain('credential')
    }
  })

  it('recognizes absolute recursive executables and pattern options after positional roots', () => {
    const binary = P === path.win32 ? 'C:\\Program Files\\Tools\\rg.exe' : '/usr/bin/rg'
    const bareBinary = P === path.win32 ? 'C:\\Tools\\rg.exe' : '/usr/bin/rg'
    const grepBinary = P === path.win32 ? 'C:\\Tools\\grep.exe' : '/usr/bin/grep'
    for (const command of [`"${binary}" fake-token .`, `${bareBinary} fake-token .`, `"${binary}" fake-token "${ancestor}"`,
      `${grepBinary} -R fake-token .`,
      `rg . "${repo}" -e fake-token`, `rg . "${repo}" --regexp fake-token`,
      `grep -R . "${repo}" -e fake-token`, `grep -R . "${repo}" -f "${P.join(repo, 'patterns.txt')}"`]) {
      expect.soft(guard('bash', { command, timeoutMs: 1000 }), command).toContain('credential')
    }
    for (const command of [`"${binary}" foo "${repo}"`, `${bareBinary} foo "${repo}"`, `${grepBinary} -R foo "${repo}"`, `rg "${repo}" -e foo`,
      `grep -R "${repo}" -e foo`, `grep -R "${repo}" -f "${P.join(repo, 'patterns.txt')}"`]) {
      expect(guard('bash', { command, timeoutMs: 1000 }), command).toBeUndefined()
    }
  })

  it('allows ordinary explicit repository roots and directory listings without exposing file contents', () => {
    expect(guard('grep', { pattern: 'foo', path: repo })).toBeUndefined()
    expect(guard('grep', { pattern: 'foo', path: `${state}-other` })).toBeUndefined()
    expect(guard('read', { file_path: P.join(repo, 'README.md') })).toBeUndefined()
    expect(guard('read', { file_path: state })).toBeUndefined()
    expect(guard('glob', { pattern: '**/*', path: state })).toBeUndefined()
    for (const name of ['bash', 'pwsh', 'run_skill_command']) {
      for (const command of [`rg foo "${repo}"`, `rg . "${repo}"`, `rg --hidden -g '*.ts' foo "${repo}"`,
        `grep -R foo "${repo}"`, `rg -e foo "${repo}"`]) {
        expect(guard(name, { command, timeoutMs: 1000 }), command).toBeUndefined()
      }
      expect(guard(name, { command: 'rg foo', workdir: repo, timeoutMs: 1000 })).toBeUndefined()
      expect(guard(name, { command: `find "${state}" -type f -print`, timeoutMs: 1000 })).toBeUndefined()
    }
  })

  it('blocks PowerShell recursive content pipelines and Windows path variants', () => {
    for (const command of [`Get-ChildItem -LiteralPath "${ancestor}" -Recurse -File | Select-String -Pattern fake-token`,
      `gci "${ancestor}" -r | Get-Content`, `dir "${ancestor}" -recurse | gc`]) {
      expect(guard('pwsh', { command, timeoutMs: 1000 }, repo), command).toContain('credential')
    }
    expect(guard('pwsh', { command: 'Get-ChildItem -Recurse | Select-String fake-token', timeoutMs: 1000 })).toContain('credential')
    expect(guard('pwsh', { command: 'Get-ChildItem -Recurse | Select-String foo', workdir: repo, timeoutMs: 1000 })).toBeUndefined()
    if (P === path.win32) {
      expect(guard('grep', { pattern: 'fake-token', path: state.toUpperCase().replaceAll('\\', '/') })).toContain('credential')
    }
  })
})
