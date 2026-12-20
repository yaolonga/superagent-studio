import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  parseGitCredentialOutput,
  resolveDeploymentGitCredential,
} from '../src/app/delivery/git-credentials.ts'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import { RemoteHostBridge } from '@superagent-studio/agent-host/remote/host-bridge'
import { createLoopbackTransportPair } from '@superagent-studio/agent-host/remote/json-rpc-peer'
import { RemoteNodeRegistry } from '@superagent-studio/agent-host/remote/node-registry'
import {
  GIT_BROKER_ENDPOINT_VAR,
  GIT_BROKER_LEASE_VAR,
  RemoteGitCredentialBroker,
} from '@superagent-studio/agent-host/remote/workspace/git-credential-broker'
import { providerEnvironment } from '@superagent-studio/agent-host/providers/shared/provider-environment'
import { remoteGitVariables } from '../src/infra/environment.ts'
import { resolveNodeGitPolicy } from '@superagent-studio/contracts/git-policy'
import { page as agentHostPage } from '@superagent-studio/agent-host/remote/management/ui/page'
import { readAgentHostConfig, writeAgentHostConfig } from '@superagent-studio/agent-host/remote/management/config'
import { testDeployment } from './fixtures/deployment.ts'

const tempDirs: string[] = []
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-managed-git-'))
  tempDirs.push(dir)
  return dir
}

const makeRef = (profileId: string, attemptId: string, fence = 1): AttemptRef => ({
  scope: { controllerId: 'ctrl-1', profileId, nodeId: 'node-1', ticketId: `ticket-${attemptId}`, assignmentId: `assign-${attemptId}` },
  runId: `run-${attemptId}`,
  attemptId,
  attemptNumber: 1,
  fence,
})

function runGitCredentialFill(input: string, env: Record<string, string | undefined>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = execFile('git', ['credential', 'fill'], {
      env: env as NodeJS.ProcessEnv,
      windowsHide: true,
      timeout: 15_000,
    }, (error, stdout, stderr) => {
      resolve({
        code: error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? 1 : 0,
        stdout,
        stderr,
      })
    })
    child.stdin?.end(input)
  })
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('control-plane resolveDeploymentGitCredential', () => {
  it('parses valid git credential output and rejects malformed values', () => {
    expect(parseGitCredentialOutput('protocol=https\nhost=github.com\nusername=bot\npassword=ghp_test123\n'))
      .toEqual({ username: 'bot', password: 'ghp_test123' })
    expect(() => parseGitCredentialOutput('username=bot\n')).toThrow(/unusable Git credentials/)
  })

  it('resolves GitHub credentials only for the exact configured repository', async () => {
    const deployment = testDeployment({ provider: 'github', repository: 'Acme/Widgets' })
    const readGithub = vi.fn(async () => ({ username: 'x-access-token', password: 'ghs_ephemeral_token' }))
    const signal = new AbortController().signal

    await expect(resolveDeploymentGitCredential(deployment, {
      protocol: 'https', host: 'github.com', path: 'acme/widgets.git',
    }, signal, readGithub)).resolves.toEqual({ username: 'x-access-token', password: 'ghs_ephemeral_token' })
    expect(readGithub).toHaveBeenCalledTimes(1)

    await expect(resolveDeploymentGitCredential(deployment, {
      protocol: 'https', host: 'github.com', path: 'acme/other.git',
    }, signal, readGithub)).rejects.toMatchObject({ executionError: { code: 'GIT_CREDENTIAL_SCOPE_MISMATCH' } })

    await expect(resolveDeploymentGitCredential(deployment, {
      protocol: 'https', host: 'evil.example', path: 'acme/widgets.git',
    }, signal, readGithub)).rejects.toMatchObject({ executionError: { code: 'GIT_CREDENTIAL_SCOPE_MISMATCH' } })

    await expect(resolveDeploymentGitCredential(deployment, {
      protocol: 'http', host: 'github.com', path: 'acme/widgets.git',
    }, signal, readGithub)).rejects.toMatchObject({ executionError: { code: 'GIT_CREDENTIAL_SCOPE_MISMATCH' } })

    await expect(resolveDeploymentGitCredential(deployment, {
      protocol: 'https', host: 'github.com', path: 'acme/../widgets',
    }, signal, readGithub)).rejects.toMatchObject({ executionError: { code: 'GIT_CREDENTIAL_INVALID' } })

    expect(readGithub).toHaveBeenCalledTimes(1)
  })

  it('resolves Gitea credentials strictly matching protocol, host, subpath, and repository', async () => {
    const deployment = testDeployment({
      provider: 'gitea',
      repository: 'team/service',
      gitea: {
        baseUrl: 'https://git.corp.local:8443/CodeHub',
        login: 'gitea-bot',
        token: 'gt_secret_value',
        noreply: 'gitea-bot@corp.local',
      },
    })
    const signal = new AbortController().signal

    await expect(resolveDeploymentGitCredential(deployment, {
      protocol: 'https', host: 'git.corp.local:8443', path: 'CodeHub/Team/Service.git',
    }, signal)).resolves.toEqual({ username: 'gitea-bot', password: 'gt_secret_value' })

    // Subpath is case-sensitive.
    await expect(resolveDeploymentGitCredential(deployment, {
      protocol: 'https', host: 'git.corp.local:8443', path: 'codehub/team/service.git',
    }, signal)).rejects.toMatchObject({ executionError: { code: 'GIT_CREDENTIAL_SCOPE_MISMATCH' } })

    await expect(resolveDeploymentGitCredential(deployment, {
      protocol: 'https', host: 'git.corp.local:8443', path: 'CodeHub/team/other.git',
    }, signal)).rejects.toMatchObject({ executionError: { code: 'GIT_CREDENTIAL_SCOPE_MISMATCH' } })
  })
})

describe('AgentHost RemoteGitCredentialBroker', () => {
  it('serves isolated credentials to real git credential fill across multiple Profiles with zero disk secrets', async () => {
    const stateDir = makeTempDir()
    const policy = resolveNodeGitPolicy({ mode: 'managed-scoped', lfs: 'optional' })
    const activeAttempts = new Set(['attempt-a', 'attempt-b'])
    const requests: Array<{ profileId: string; host: string; path: string }> = []

    const broker = new RemoteGitCredentialBroker({
      stateDir,
      gitPolicy: policy,
      isAttemptActive: ref => activeAttempts.has(ref.attemptId),
      requestCredential: async req => {
        requests.push({ profileId: req.ref.scope.profileId, host: req.host, path: req.path })
        if (req.ref.scope.profileId === 'profile-a') {
          return { username: 'bot-a', password: 'secret-token-a' }
        }
        return { username: 'bot-b', password: 'secret-token-b' }
      },
    })
    await broker.start()
    try {
      const refA = makeRef('profile-a', 'attempt-a')
      const refB = makeRef('profile-b', 'attempt-b')
      const envA = broker.issueLease(refA, { providerId: 'github', site: 'https://github.com', repository: 'acme/repo-a' })
      const envB = broker.issueLease(refB, { providerId: 'gitea', site: 'https://git.local/sub', repository: 'org/repo-b' })

      // Verify zero secrets or leases are written to the isolated gitconfig on disk.
      const cfgA = readFileSync(envA.GIT_CONFIG_GLOBAL!, 'utf8')
      expect(cfgA).not.toContain('secret-token-a')
      expect(cfgA).not.toContain(envA[GIT_BROKER_LEASE_VAR]!)
      expect(cfgA).toContain('useHttpPath = true')

      // Profile A succeeds for acme/repo-a (including Git LFS path).
      const fillA = await runGitCredentialFill(
        'protocol=https\nhost=github.com\npath=acme/repo-a.git\n\n',
        { ...process.env, ...remoteGitVariables(policy), ...envA },
      )
      expect(fillA.code).toBe(0)
      expect(fillA.stdout).toContain('username=bot-a')
      expect(fillA.stdout).toContain('password=secret-token-a')

      const fillLfsA = await runGitCredentialFill(
        'protocol=https\nhost=github.com\npath=acme/repo-a.git/info/lfs/objects/batch\n\n',
        { ...process.env, ...remoteGitVariables(policy), ...envA },
      )
      expect(fillLfsA.code).toBe(0)
      expect(fillLfsA.stdout).toContain('username=bot-a')
      expect(fillLfsA.stdout).toContain('password=secret-token-a')

      // Profile B succeeds for git.local/sub/org/repo-b.
      const fillB = await runGitCredentialFill(
        'protocol=https\nhost=git.local\npath=sub/org/repo-b.git\n\n',
        { ...process.env, ...remoteGitVariables(policy), ...envB },
      )
      expect(fillB.code).toBe(0)
      expect(fillB.stdout).toContain('username=bot-b')
      expect(fillB.stdout).toContain('password=secret-token-b')

      // Cross-repo attempt from Profile A is blocked locally before reaching the control plane.
      const countBeforeCross = requests.length
      const cross = await runGitCredentialFill(
        'protocol=https\nhost=git.local\npath=sub/org/repo-b.git\n\n',
        { ...process.env, ...remoteGitVariables(policy), ...envA },
      )
      expect(cross.stdout).not.toContain('password=')
      expect(requests.length).toBe(countBeforeCross)

      // Revoking attempt A immediately removes its gitconfig and invalidates its lease.
      const leaseA = envA[GIT_BROKER_LEASE_VAR]!
      const endpoint = envA[GIT_BROKER_ENDPOINT_VAR]!
      broker.revokeAttempt('attempt-a')
      expect(existsSync(envA.GIT_CONFIG_GLOBAL!)).toBe(false)
      const afterRevoke = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${leaseA}` },
        body: JSON.stringify({ protocol: 'https', host: 'github.com', path: 'acme/repo-a.git' }),
      })
      expect(afterRevoke.status).toBe(401)
    } finally {
      await broker.close()
    }
  })

  it('blocks LFS credential paths when policy.lfs is disabled and enforces allowedOrigins', async () => {
    const stateDir = makeTempDir()
    const policy = resolveNodeGitPolicy({
      mode: 'managed-scoped',
      lfs: 'disabled',
      allowedOrigins: ['https://github.com/acme/allowed'],
    })
    const broker = new RemoteGitCredentialBroker({
      stateDir,
      gitPolicy: policy,
      isAttemptActive: () => true,
      requestCredential: async () => ({ username: 'bot', password: 'tok' }),
    })
    await broker.start()
    try {
      const ref = makeRef('profile-a', 'attempt-lfs')
      expect(() => broker.issueLease(ref, { providerId: 'github', site: 'https://github.com', repository: 'acme/forbidden' }))
        .toThrow('REMOTE_GIT_ORIGIN_FORBIDDEN')

      const env = broker.issueLease(ref, { providerId: 'github', site: 'https://github.com', repository: 'acme/allowed' })
      const lfsRes = await fetch(env[GIT_BROKER_ENDPOINT_VAR]!, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env[GIT_BROKER_LEASE_VAR]!}` },
        body: JSON.stringify({ protocol: 'https', host: 'github.com', path: 'acme/allowed.git/info/lfs' }),
      })
      expect(lfsRes.status).toBe(403)
    } finally {
      await broker.close()
    }
  })

  it('merges per-Attempt managed-scoped env cleanly in providerEnvironment', () => {
    const policy = resolveNodeGitPolicy({ mode: 'managed-scoped' })
    const ref = makeRef('profile-a', 'attempt-env')
    const env = providerEnvironment(
      { PATH: '/usr/bin', GIT_CONFIG_GLOBAL: '/home/user/.gitconfig' },
      {
        stateDir: '/tmp/agent-host',
        gitPolicy: policy,
        toolsForTicket: () => [],
        environmentForTicket: () => ({}),
        environmentForAttempt: passed => passed.attemptId === 'attempt-env'
          ? { GIT_CONFIG_GLOBAL: '/tmp/agent-host/git-broker/attempts/a.gitconfig', [GIT_BROKER_ENDPOINT_VAR]: 'http://127.0.0.1:9999/credential', [GIT_BROKER_LEASE_VAR]: 'lease-hex' }
          : {},
      },
      ref.scope.ticketId,
      {},
      ref,
    )
    expect(env.GIT_CONFIG_GLOBAL).toBe('/tmp/agent-host/git-broker/attempts/a.gitconfig')
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(env.GIT_ASKPASS).toBe('')
    expect(env[GIT_BROKER_ENDPOINT_VAR]).toBe('http://127.0.0.1:9999/credential')
    expect(env[GIT_BROKER_LEASE_VAR]).toBe('lease-hex')
  })
})

describe('RemoteHostBridge <-> RemoteNodeRegistry git.credential negotiation', () => {
  it('negotiates gitCredentialBrokerVersion=1 and proxies authorized git.credential calls', async () => {
    const [hostTransport, controlTransport] = createLoopbackTransportPair()
    const onGitCredential = vi.fn(async (_nodeId: string, params: { path: string }) => {
      expect(params.path).toBe('acme/widgets')
      return { username: 'bot', password: 'ephemeral-password' }
    })
    const registry = new RemoteNodeRegistry({
      owner: { controllerId: 'ctrl-1', profileId: 'profile-1' },
      onGitCredential,
    })
    registry.bindTransport(controlTransport, 'node-1')
    const bridge = new RemoteHostBridge(hostTransport, {
      nodeId: 'node-1',
      nodeIncarnation: 'inc-1',
      hostname: 'host-1',
      platform: 'linux',
      arch: 'x64',
      agentHostVersion: '0.2.0',
      gitCredentialBrokerVersion: 1,
      gateway: {} as never,
      probeRuntime: () => [],
    })
    try {
      const hello = await bridge.connectHandshake()
      expect(hello.accepted).toBe(true)
      if (hello.accepted) {
        expect(hello.gitCredentialBrokerVersion).toBe(1)
      }
      expect(bridge.gitCredentialBrokerNegotiated).toBe(true)

      const cred = await bridge.requestGitCredential({
        ref: makeRef('profile-1', 'attempt-1'),
        protocol: 'https',
        host: 'github.com',
        path: 'acme/widgets',
      })
      expect(cred).toEqual({ username: 'bot', password: 'ephemeral-password' })
      expect(onGitCredential).toHaveBeenCalledTimes(1)
    } finally {
      bridge.close()
      registry.closeAll()
    }
  })

  it('does not negotiate gitCredentialBrokerVersion when the control plane does not register onGitCredential', async () => {
    const [hostTransport, controlTransport] = createLoopbackTransportPair()
    const registry = new RemoteNodeRegistry({
      owner: { controllerId: 'ctrl-1', profileId: 'profile-1' },
    })
    registry.bindTransport(controlTransport, 'node-1')
    const bridge = new RemoteHostBridge(hostTransport, {
      nodeId: 'node-1',
      nodeIncarnation: 'inc-1',
      hostname: 'host-1',
      platform: 'linux',
      arch: 'x64',
      agentHostVersion: '0.2.0',
      gitCredentialBrokerVersion: 1,
      gateway: {} as never,
      probeRuntime: () => [],
    })
    try {
      const hello = await bridge.connectHandshake()
      expect(hello.accepted).toBe(true)
      expect(bridge.gitCredentialBrokerNegotiated).toBe(false)
      await expect(bridge.requestGitCredential({
        ref: makeRef('profile-1', 'attempt-1'),
        protocol: 'https',
        host: 'github.com',
        path: 'acme/widgets',
      })).rejects.toMatchObject({ executionError: { code: 'UNSUPPORTED_CAPABILITY' } })
    } finally {
      bridge.close()
      registry.closeAll()
    }
  })
})

describe('AgentHost gitPolicy management config & UI', () => {
  it('persists managed-scoped gitPolicy through AgentHost config and exposes UI controls', () => {
    const dir = makeTempDir()
    const configPath = join(dir, 'agent-host.config.json')
    const saved = writeAgentHostConfig({
      nodeId: 'node-managed-1',
      stateDir: dir,
      servers: [],
      gitPolicy: {
        mode: 'managed-scoped',
        lfs: 'required',
        allowedRefPrefix: 'refs/heads/ticket/',
        allowedOrigins: ['https://github.com/acme/widgets.git'],
      },
    }, configPath)
    expect(saved.gitPolicy).toMatchObject({ mode: 'managed-scoped', lfs: 'required' })
    expect(readAgentHostConfig(configPath).gitPolicy).toMatchObject({
      mode: 'managed-scoped',
      lfs: 'required',
      allowedRefPrefix: 'refs/heads/ticket/',
      allowedOrigins: ['https://github.com/acme/widgets.git'],
    })
    expect(agentHostPage).toContain('id="gitPolicyMode"')
    expect(agentHostPage).toContain('value="managed-scoped"')
    expect(agentHostPage).toContain('id="gitPolicyLfs"')
    expect(agentHostPage).toContain('id="gitAllowedRefPrefix"')
    expect(agentHostPage).toContain('id="gitAllowedOrigins"')
  })
})
