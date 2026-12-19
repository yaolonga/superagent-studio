import { realpathSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import type { NodeGitPolicy } from './git-policy.js'

/** Commands workers need, which `blockedCommands` cannot block: the shims and git. */
export const WORKER_COMMANDS: readonly string[] = ['gh', 'git', 'lark-cli']
export const workerBin = (stateDir: string): string => join(stateDir, 'worker-bin')
export const workerGitConfig = (stateDir: string): string => join(stateDir, 'worker-gitconfig')
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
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
    ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
    GIT_CONFIG_GLOBAL: workerGitConfig(stateDir), GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
    GIT_ASKPASS: '', SSH_ASKPASS: undefined, GIT_TERMINAL_PROMPT: '0',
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
