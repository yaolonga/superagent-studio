/**
 * Process environment and CLI shims that bind git, gh, and lark-cli to the deployment's accounts and block disallowed commands.
 * Variables read by workers avoid `KEY|PASSWORD|SECRET|TOKEN` in their names because DSH strips credential-shaped variables from child environments.
 * Provides default-path guardrails rather than an OS-level security boundary, as workers run under the operator's OS user.
 */
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import type { SubprocessOutputReader, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Deployment } from '../deployment.ts'
import { resolveBaseBranch } from './base-branch.ts'
import { SetupError } from '../setup.ts'
import { CliError } from './commands.ts'
import type { NodeGitPolicy } from './git-policy.ts'

const MARKER = '# Written by dsh-superagent on every start; edits are lost.'
/** Markers of files written under the project's earlier names (`dsh-tag`, `dsh-go`, `dsh-freelancer`), which `dsh-superagent` owns and replaces too. */
const LEGACY_MARKERS = ['dsh-tag', 'dsh-go', 'dsh-freelancer'].map(name => `# Written by ${name} on every start; edits are lost.`)
/** Commands workers need, which `blockedCommands` cannot block: the shims and git. */
export const WORKER_COMMANDS: readonly string[] = ['gh', 'git', 'lark-cli']
export const workerBin = (stateDir: string): string => join(stateDir, 'worker-bin')
export const workerGitConfig = (stateDir: string): string => join(stateDir, 'worker-gitconfig')
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const gitQuote = (value: string): string => `"${value.replace(/[\\"]/g, char => `\\${char}`)}"`
export const credentialHelper = (cli: string): string => `!${shellQuote(cli)} auth git-credential`

export function sameDirectory(a: string, b: string): boolean {
  const real = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
  return real(a) === real(b)
}
export function withoutDirectory(path: string, dir: string): string {
  return path.split(delimiter).filter(entry => !sameDirectory(entry, dir)).join(delimiter)
}

/**
 * The variables that tell git which repository, work tree and index to act on. A host started inside git, such as by
 * `git rebase --exec`, passes them on, and a git started below it would act on that repository. GIT_CEILING_DIRECTORIES is
 * kept: it names no repository, and it stops git's search for one where the operator chose.
 */
export const GIT_LOCATION: readonly string[] = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']

/**
 * Returns environment variable overrides that strip ambient GitHub tokens, interactive prompts, the repository the host's own
 * environment may name, and operator git identity/config overrides.
 */
export function agentVariables(stateDir: string): Record<string, string | undefined> {
  return {
    GH_TOKEN: undefined, GITHUB_TOKEN: undefined,
    // A worker's git finds the repository from its directory, never from the host's environment.
    ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
    GIT_CONFIG_GLOBAL: workerGitConfig(stateDir), GIT_CONFIG_NOSYSTEM: '1',
    // Clear environment git config overrides; configuration passed through the environment would otherwise reach every git command the agent runs.
    GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
    // When the credential helper has no answer, git must fail rather than prompt; `GIT_ASKPASS: ''` also overrides `core.askPass` and `SSH_ASKPASS`.
    GIT_ASKPASS: '', SSH_ASKPASS: undefined, GIT_TERMINAL_PROMPT: '0',
    // Clear operator commit identity variables; prompts specify commit identity and operator env vars would override what a worker sets.
    GIT_AUTHOR_NAME: undefined, GIT_COMMITTER_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_EMAIL: undefined,
  }
}

/**
 * Environment used by Git commands on a remote AgentHost.
 *
 * - `host-native`: keeps global/system Git configuration and GIT_ASKPASS intact
 *   so the node's own Git Credential Manager or user helper works non-interactively.
 * - `managed-scoped`: isolates Git from host global/system configs and askpass,
 *   requiring an explicit per-Attempt scoped gitconfig + credential broker lease.
 */
export function remoteGitVariables(policy: NodeGitPolicy, platform = process.platform): Record<string, string | undefined> {
  const managed = policy.mode === 'managed-scoped'
  return {
    ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    GIT_CONFIG_COUNT: undefined,
    GIT_CONFIG_PARAMETERS: undefined,
    GIT_CONFIG_NOSYSTEM: managed ? '1' : undefined,
    ...(managed ? { GIT_CONFIG_GLOBAL: platform === 'win32' ? 'NUL' : '/dev/null', GIT_ASKPASS: '', SSH_ASKPASS: undefined } : {}),
    GIT_AUTHOR_NAME: undefined,
    GIT_COMMITTER_NAME: undefined,
    GIT_AUTHOR_EMAIL: undefined,
    GIT_COMMITTER_EMAIL: undefined,
    GIT_TERMINAL_PROMPT: '0',
    ...(policy.lfs === 'disabled' ? { GIT_LFS_SKIP_SMUDGE: '1' } : {}),
    ...(platform === 'win32' ? { GCM_INTERACTIVE: 'never' } : {}),
  }
}

/** True when a regular file starts with the dsh-superagent marker in its first two lines; a symbolic link, directory, or other non-regular file never counts as written by dsh-superagent. */
async function written(file: string): Promise<boolean> {
  if (!(await lstat(file)).isFile()) return false
  const head = (await readFile(file, 'utf8')).split('\n', 2)
  return [MARKER, ...LEGACY_MARKERS].some(marker => head.includes(marker))
}
async function own(file: string, text: string, mode = 0o644): Promise<void> {
  let foreign = false
  try { foreign = !await written(file) } catch { /* The file does not exist yet. */ }
  if (foreign) throw new SetupError('foreignFile', { file })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, text, { mode })
  await rename(temporary, file)
}

/**
 * Atomically writes worker CLI shims and the isolated git configuration file into the state directory, refusing to overwrite foreign files.
 * Each shim strips the shim directory from PATH before exec so wrapper scripts resolving `gh` or `lark-cli` by name reach the real binary.
 */
export async function writeEnvironment(
  deployment: Pick<Deployment, 'stateDir' | 'repository' | 'github' | 'gitea' | 'feishu' | 'provider' | 'baseBranch'>,
  blockedCommands: readonly string[],
): Promise<void> {
  const { stateDir, github, gitea, feishu } = deployment
  const dir = workerBin(stateDir)
  await mkdir(dir, { recursive: true })
  const before = await readdir(dir)
  for (const name of before) { const file = join(dir, name); if (!await written(file)) throw new SetupError('foreignFile', { file }) }
  // Workers may be running concurrently: write each shim to a temp file and atomically rename it so no command ever resolves past the shim directory.
  const kept = new Set<string>()
  const shim = async (name: string, body: string): Promise<void> => {
    const temporary = join(dir, `.${name}.${process.pid}.tmp`)
    await writeFile(temporary, `#!/bin/sh\n${MARKER}\n${body}\n`, { mode: 0o755 })
    await rename(temporary, join(dir, name))
    kept.add(name)
  }
  const withoutShims = [
    `self=${shellQuote(dir)}`, 'rest=', 'IFS=:', 'set -f',
    'for entry in $PATH; do [ "$entry" = "$self" ] || rest="${rest:+$rest:}$entry"; done',
    'set +f', 'unset IFS', 'PATH=$rest', 'export PATH',
  ].join('\n')
  const run = (program: string): string => `${withoutShims}\nexec ${shellQuote(program)} "$@"`
  const fail = (message: string): string => `echo ${shellQuote(message)} >&2\nexit 1`
  const baseBranch = resolveBaseBranch(deployment.baseBranch)
  const useGitea = deployment.provider === 'gitea' && !!gitea
  const ghShim = (program: string): string => {
    if (!baseBranch) return run(program)
    return [
      withoutShims,
      `exec ${shellQuote(process.execPath)} - "$@" <<'DSH_GH_REQUEST'`,
      `'use strict';`,
      `const { spawnSync } = require('node:child_process');`,
      `const cli = ${JSON.stringify(program)};`,
      `const baseBranch = ${JSON.stringify(baseBranch)};`,
      `const args = process.argv.slice(2);`,
      `const isPrCreate = (() => {`,
      `  const pos = [];`,
      `  for (let i = 0; i < args.length; i++) {`,
      `    const a = args[i];`,
      `    if (a === '--') break;`,
      `    if (a === '-R' || a === '--repo') { i++; continue; }`,
      `    if (a.startsWith('-')) continue;`,
      `    pos.push(a);`,
      `    if (pos.length === 2) break;`,
      `  }`,
      `  return pos[0] === 'pr' && pos[1] === 'create';`,
      `})();`,
      `if (isPrCreate && !args.includes('--help') && !args.includes('-h')) {`,
      `  let seenBase = null;`,
      `  let missingValue = false;`,
      `  for (let i = 0; i < args.length; i++) {`,
      `    const a = args[i];`,
      `    if (a === '--') break;`,
      `    if (a === '--base' || a === '-B') {`,
      `      if (i + 1 >= args.length) { missingValue = true; break; }`,
      `      seenBase = args[++i];`,
      `    } else if (a.startsWith('--base=')) {`,
      `      seenBase = a.slice(7);`,
      `    } else if (a.startsWith('-B') && a.length > 2) {`,
      `      seenBase = a.slice(2);`,
      `    }`,
      `  }`,
      `  if (missingValue) {`,
      `    console.error('gh pr create requires --base ' + baseBranch);`,
      `    process.exit(1);`,
      `  }`,
      `  if (seenBase !== null) {`,
      `    if (seenBase !== baseBranch) {`,
      `      console.error('Rejected gh pr create: --base ' + JSON.stringify(seenBase) + ' does not match configured base branch ' + JSON.stringify(baseBranch));`,
      `      process.exit(1);`,
      `    }`,
      `  } else {`,
      `    args.push('--base', baseBranch);`,
      `  }`,
      `}`,
      `const result = spawnSync(cli, args, { stdio: 'inherit' });`,
      `if (result.error) { console.error(result.error.message); process.exit(1); }`,
      `process.exit(result.status ?? 1);`,
      'DSH_GH_REQUEST',
    ].join('\n')
  }
  await shim('gh', useGitea ? fail('gh is unavailable: this installation uses Gitea.') : ghShim(github.cli))
  await shim('lark-cli', feishu ? run(feishu.cli) : fail('lark-cli is unavailable: this installation has no Feishu bot.'))
  for (const name of new Set(blockedCommands.filter(name => !WORKER_COMMANDS.includes(name)))) {
    await shim(name, fail(`${name} is blocked in this installation; it acts as ${github.login}.`))
  }

  let credentialSection: string[]
  if (useGitea) {
    // Both helper lookup and its response are limited to this repository, including deployment subpaths.
    const site = new URL(gitea.baseUrl)
    const origin = site.origin
    const rewriteBase = gitea.baseUrl.replace(/\/+$/, '')
    const host = new URL(gitea.baseUrl).host
    const repositoryPath = [site.pathname.replace(/^\/+|\/+$/g, ''), deployment.repository].filter(Boolean).join('/')
    const helperPath = join(dir, 'git-credential-forge')
    await shim('git-credential-forge', [
      '[ "$1" = "get" ] || exit 0',
      'protocol= host= path=',
      'while IFS= read -r line && [ -n "$line" ]; do',
      '  case "$line" in protocol=*) protocol=${line#protocol=};; host=*) host=${line#host=};; path=*) path=${line#path=};; esac',
      'done',
      `[ "$protocol" = ${shellQuote(site.protocol.slice(0, -1))} ] && [ "$host" = ${shellQuote(host)} ] || exit 0`,
      `case "$path" in ${shellQuote(repositoryPath)}|${shellQuote(`${repositoryPath}.git`)}) ;; *) exit 0;; esac`,
      `printf 'username=%s\\npassword=%s\\n' ${shellQuote(gitea.login)} ${shellQuote(gitea.token)}`,
    ].join('\n'))
    await shim('gitea-api', [
      // The program and its credential travel through stdin, never argv or a credential-shaped worker variable.
      `exec ${shellQuote(process.execPath)} - "$@" <<'DSH_GITEA_REQUEST'`,
      `const token = ${JSON.stringify(gitea.token)};`,
      `const base = ${JSON.stringify(`${gitea.baseUrl.replace(/\/+$/, '')}/api/v1/`)};`,
      `const baseBranch = ${JSON.stringify(baseBranch)};`,
      'const [method, endpoint, body] = process.argv.slice(2);',
      'const fail = error => { console.error(String(error.message ?? error).split(token).join("[redacted]")); process.exitCode = 1; };',
      'async function request() {',
      '  if (!method || !endpoint) throw new Error("usage: gitea-api METHOD ENDPOINT [JSON]");',
      '  if (/^[a-z]+:|^\\/|(?:^|\\/)\\.\\.(?:\\/|$)/i.test(endpoint)) throw new Error("Expected a relative Gitea API endpoint");',
      '  let effectiveBody = body;',
      '  if (baseBranch && String(method).toUpperCase() === "POST" && /^repos\\/[^/?]+\\/[^/?]+\\/pulls(?:\\?.*)?$/i.test(endpoint)) {',
      '    let payload = {};',
      '    if (effectiveBody) {',
      '      try { payload = JSON.parse(effectiveBody); } catch { throw new Error("Expected valid JSON body for Gitea pull request"); }',
      '      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Expected JSON object body for Gitea pull request");',
      '    }',
      '    if (payload.base === undefined || payload.base === null || payload.base === "") {',
      '      payload.base = baseBranch;',
      '      effectiveBody = JSON.stringify(payload);',
      '    } else if (payload.base !== baseBranch) {',
      '      throw new Error("Rejected Gitea pull request: base " + JSON.stringify(payload.base) + " does not match configured base branch " + JSON.stringify(baseBranch));',
      '    }',
      '  }',
      '  const target = new URL(endpoint, base);',
      '  if (!target.href.startsWith(base)) throw new Error("Expected a relative Gitea API endpoint");',
      '  const response = await fetch(target, { method, redirect: "error",',
      '    headers: { Authorization: `token ${token}`, ...(effectiveBody ? { "Content-Type": "application/json" } : {}) },',
      '    ...(effectiveBody ? { body: effectiveBody } : {}), signal: AbortSignal.timeout(30000) });',
      '  const text = await response.text();',
      '  if (!response.ok) throw new Error(`Gitea API ${response.status}: ${text.slice(0, 300)}`);',
      '  process.stdout.write(text.split(token).join("[redacted]"));',
      '}',
      'request().catch(fail);',
      'DSH_GITEA_REQUEST',
    ].join('\n'))
    credentialSection = [
      `[credential "${origin}"]`, '\tuseHttpPath = true', `\thelper = ${gitQuote(helperPath)}`,
      `[url "${rewriteBase}/"]`, `\tinsteadOf = git@${host}:`, `\tinsteadOf = ssh://git@${host}/`,
    ]
  } else {
    credentialSection = [
      '[credential "https://github.com"]', `\thelper = ${gitQuote(credentialHelper(github.cli))}`,
      '[url "https://github.com/"]', '\tinsteadOf = git@github.com:', '\tinsteadOf = ssh://git@github.com/',
    ]
  }

  for (const name of before) if (!kept.has(name)) await unlink(join(dir, name))
  await own(workerGitConfig(stateDir), [
    MARKER,
    // Make git refuse to commit without an explicit identity set by the worker instead of guessing from the operator's OS user.
    '[user]', '\tuseConfigOnly = true',
    '[credential]', '\thelper =',
    ...credentialSection,
    // Include Git LFS filters because the operator's global gitconfig (which usually holds them) is ignored.
    '[filter "lfs"]', '\tclean = git-lfs clean -- %f', '\tsmudge = git-lfs smudge -- %f', '\tprocess = git-lfs filter-process', '\trequired = true',
  ].join('\n') + '\n')
}

/** Applies environment overrides and prepends worker shims to `process.env.PATH`, returning a restore callback. */
export function applyEnvironment(variables: Record<string, string | undefined>, stateDir: string, path: string): () => void {
  const values = { ...variables, PATH: [workerBin(stateDir), path].join(delimiter) }
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]))
  const apply = (env: Record<string, string | undefined>): void => { for (const [name, value] of Object.entries(env)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } }
  apply(values)
  return () => { apply(previous) }
}

/** Spawns a command through the DSH subprocess runtime, which strips credential-shaped environment variables. */
export async function runAsWorker(subprocess: SubprocessRuntime, argv: string[], cwd: string, signal: AbortSignal, env?: Record<string, string>): Promise<string> {
  const handle = subprocess.spawn({ argv, cwd, graceMs: 2000, signal, ...env ? { env } : {}, stdio: { stdin: 'ignore', stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 16 } } })
  const { exitCode } = await handle.done
  const read = (reader: SubprocessOutputReader | undefined): string => reader?.readFrom(0).text ?? ''
  if (exitCode === 0) return read(handle.collected.stdout)
  const ended = exitCode === null ? 'was stopped before it finished' : `exited with ${exitCode}`
  throw new CliError(read(handle.collected.stderr).trim() || `${argv.join(' ')} ${ended}`, undefined, exitCode ?? undefined)
}

/** Verifies that worker git invocations resolve the deployment's credential helper. */
export async function verifyEnvironment(deployment: Pick<Deployment, 'github' | 'gitea' | 'provider' | 'stateDir'>, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const { github, gitea, stateDir } = deployment
  const useGitea = deployment.provider === 'gitea' && !!gitea
  const origin = useGitea ? new URL(gitea.baseUrl).origin : 'https://github.com'
  const expectedHelper = useGitea ? join(workerBin(stateDir), 'git-credential-forge') : credentialHelper(github.cli)
  // `-z` separates fields with NUL and never quotes paths.
  const helpers = (await runAsWorker(subprocess, ['git', 'config', '-z', '--show-origin', '--get-all', `credential.${origin}.helper`], stateDir, AbortSignal.any([signal, AbortSignal.timeout(60_000)])).catch(() => '')).split('\0')
  if (helpers.join('\0') !== [`file:${workerGitConfig(stateDir)}`, expectedHelper, ''].join('\0')) throw new SetupError('gitTooOld')
}

/**
 * Verifies that a ticket directory's local or worktree git config defines no custom `credential.*` or `http.*extraheader`
 * keys, which the agent's git would read from the repository's own config and act on.
 */
export async function verifyDirectory(directory: string, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const keys = ['git', 'config', '-z', '--show-scope', '--get-regexp', '^(credential\\..*|http\\..*extraheader)$']
  // `git config --get-regexp` exits with code 1 when no keys match.
  const output = await runAsWorker(subprocess, keys, directory, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
    .catch((error: unknown) => { if (error instanceof CliError && error.exitCode === 1) return ''; throw error })
  const scoped = output.split('\0')
  const local = scoped.flatMap((scope, index) => index % 2 === 0 && (scope === 'local' || scope === 'worktree') ? [scoped[index + 1]!.split('\n')[0]!] : [])
  if (local.length) throw new Error(`The git configuration of the repository in ${directory} sets ${local.join(', ')}, which the agent's git would also read; remove them.`)
}
