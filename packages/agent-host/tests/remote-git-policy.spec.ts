import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AttemptRef } from '@superagent-studio/contracts/hosted'
import { remoteGitVariables } from '@superagent-studio/contracts/env'
import {
  DEFAULT_NODE_GIT_POLICY,
  isAllowedGitOrigin,
  isAllowedGitRef,
  normalizeGitOrigin,
  resolveNodeGitPolicy,
} from '@superagent-studio/contracts/git-policy'
import { ensureRemoteWorkspace } from '../src/remote/workspace/git-worktree.ts'

const ref: AttemptRef = {
  scope: { controllerId: 'controller', profileId: 'profile', ticketId: 'ticket', assignmentId: 'assignment' },
  runId: 'run', attemptId: 'attempt', attemptNumber: 1, fence: 1,
}

describe('remote NodeGitPolicy', () => {
  it('uses host-native defaults without introducing local worker config', () => {
    expect(resolveNodeGitPolicy()).toEqual(DEFAULT_NODE_GIT_POLICY)
    const variables = remoteGitVariables(DEFAULT_NODE_GIT_POLICY, 'win32')
    expect(variables).toMatchObject({
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GH_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
    })
    expect(variables).not.toHaveProperty('GIT_CONFIG_GLOBAL')
    expect(variables.GIT_CONFIG_NOSYSTEM).toBeUndefined()
    expect(variables).not.toHaveProperty('GIT_ASKPASS')
    expect(variables).not.toHaveProperty('PATH')
    expect(variables).not.toHaveProperty('GIT_LFS_SKIP_SMUDGE')
    expect(remoteGitVariables(resolveNodeGitPolicy({ lfs: 'disabled' }), 'linux')).toMatchObject({
      GIT_LFS_SKIP_SMUDGE: '1',
    })
  })

  it('normalizes repository URLs and rejects credential bearing origins', () => {
    expect(normalizeGitOrigin('https://github.com/acme/project.git/')).toBe('https://github.com/acme/project')
    expect(() => normalizeGitOrigin('https://user:token@github.com/acme/project.git')).toThrow('REMOTE_GIT_POLICY_INVALID')
    const policy = resolveNodeGitPolicy({ allowedOrigins: ['https://github.com/acme/project.git'] })
    expect(isAllowedGitOrigin(policy, 'https://github.com/acme/project')).toBe(true)
    expect(isAllowedGitOrigin(policy, 'https://github.com/acme/other')).toBe(false)
  })

  it('validates the branch namespace without treating a prefix as an arbitrary path', () => {
    const policy = resolveNodeGitPolicy({ allowedRefPrefix: 'refs/heads/ticket/' })
    expect(isAllowedGitRef(policy, 'refs/heads/ticket/abc')).toBe(true)
    expect(isAllowedGitRef(policy, 'refs/heads/feature/abc')).toBe(false)
    expect(() => resolveNodeGitPolicy({ allowedRefPrefix: 'refs/heads/../' })).toThrow('REMOTE_GIT_POLICY_INVALID')
  })

  it('rejects repository preparation before invoking Git when the node policy is unavailable or missing managed-scoped env', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'superagent-git-policy-'))
    try {
      await expect(ensureRemoteWorkspace(stateDir, ref, '/control/ticket',
        { providerId: 'github', site: 'https://github.com', repository: 'acme/project' },
        'main', { gitPolicy: resolveNodeGitPolicy({ mode: 'unavailable' }) }))
        .rejects.toThrow('REMOTE_GIT_UNAVAILABLE')

      await expect(ensureRemoteWorkspace(stateDir, ref, '/control/ticket',
        { providerId: 'github', site: 'https://github.com', repository: 'acme/project' },
        'main', { gitPolicy: resolveNodeGitPolicy({ mode: 'managed-scoped' }) }))
        .rejects.toThrow('REMOTE_GIT_MANAGED_CREDENTIALS_UNAVAILABLE')

      const managedEnv = remoteGitVariables(resolveNodeGitPolicy({ mode: 'managed-scoped' }), 'linux')
      expect(managedEnv).toMatchObject({
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ASKPASS: '',
        GIT_TERMINAL_PROMPT: '0',
      })
    } finally { rmSync(stateDir, { recursive: true, force: true }) }
  })
})
