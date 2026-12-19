import { delimiter } from 'node:path'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import { agentVariables, remoteGitVariables, withoutDirectory, workerBin } from '@superagent-studio/contracts/env'
import type { LocalProviderAdapterHost } from './registration.ts'

/** Build a child environment while preserving the local/remote Git boundary. */
export function providerEnvironment(
  parent: Record<string, string | undefined>,
  host: LocalProviderAdapterHost,
  ticketId: string,
  extra: Record<string, string | undefined> = {},
  ref?: AttemptRef,
): Record<string, string | undefined> {
  const hostEnv = host.environmentForTicket(ticketId)
  const gitEnv = host.gitPolicy ? remoteGitVariables(host.gitPolicy) : agentVariables(host.stateDir)
  const attemptEnv = ref ? (host.environmentForAttempt?.(ref) ?? {}) : {}
  const env: Record<string, string | undefined> = { ...parent, ...hostEnv, ...gitEnv, ...attemptEnv, ...extra }
  if (host.gitPolicy) {
    env.PATH = parent.PATH ?? process.env.PATH ?? ''
  } else {
    const bin = workerBin(host.stateDir)
    env.PATH = [bin, withoutDirectory(parent.PATH ?? process.env.PATH ?? '', bin)].filter(Boolean).join(delimiter)
  }
  return env
}
