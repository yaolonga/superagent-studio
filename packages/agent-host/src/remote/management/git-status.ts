/** Read-only Git and LFS detection; never authenticates, contacts a repository or runs an agent. */
import { execFile } from 'node:child_process'
import { remoteGitVariables } from '@superagent-studio/contracts/env'
import { resolveNodeGitPolicy, type NodeGitPolicy } from '@superagent-studio/contracts/git-policy'
import type { NodeGitStatus } from '@superagent-studio/contracts/remote-protocol'

export type NodeGitProbeRunner = (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<string>

const runGit: NodeGitProbeRunner = (args, env) => new Promise((resolve, reject) => {
  const child = execFile('git', [...args], { env, timeout: 3000, windowsHide: true, maxBuffer: 8192 }, (error, stdout) => {
    if (error) reject(error)
    else resolve(stdout)
  })
  child.stdin?.end()
})

async function versionOf(run: NodeGitProbeRunner, args: readonly string[], pattern: RegExp, env: NodeJS.ProcessEnv) {
  try {
    const output = await run(args, env)
    const version = pattern.exec(output.trim())?.[1]
    return version ? { available: true, version } : { available: false }
  } catch {
    // Failure output can contain credential-helper paths or account names.
    // Report only capability absence across the remote boundary.
    return { available: false }
  }
}

export async function probeNodeGitStatus(
  input?: NodeGitPolicy,
  run: NodeGitProbeRunner = runGit,
): Promise<NodeGitStatus> {
  const policy = resolveNodeGitPolicy(input)
  const env = { ...process.env, ...remoteGitVariables(policy) }
  const [git, lfs] = await Promise.all([
    versionOf(run, ['--version'], /^git version ([0-9][A-Za-z0-9.+()_-]{0,79})$/, env),
    versionOf(run, ['lfs', 'version'], /^git-lfs\/([0-9][A-Za-z0-9.+()_-]{0,79})(?:\s|$)/, env),
  ])
  return {
    git, lfs, mode: policy.mode, lfsPolicy: policy.lfs,
    allowedOriginsCount: policy.allowedOrigins?.length ?? null,
    checkedAt: new Date().toISOString(),
  }
}

/** Deduplicate simultaneous direct/client/Hub handshakes without hiding an explicit refresh. */
export function createNodeGitStatusProbe(policy?: NodeGitPolicy) {
  let pending: Promise<NodeGitStatus> | undefined
  let cached: NodeGitStatus | undefined
  return (refresh = false): Promise<NodeGitStatus> => {
    if (pending) return pending
    if (!refresh && cached && Date.now() - Date.parse(cached.checkedAt) < 30_000) return Promise.resolve(cached)
    pending = probeNodeGitStatus(policy).then(status => { cached = status; return status }).finally(() => { pending = undefined })
    return pending
  }
}
