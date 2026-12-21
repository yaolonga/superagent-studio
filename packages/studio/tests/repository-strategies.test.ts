import { describe, expect, it } from 'vitest'
import { giteaStrategy } from '../src/server/services/repositories/gitea.js'
import {
  canonicalRepoName,
  normalizeBaseUrl,
  repositoryKey,
} from '../src/server/services/repositories/normalize.js'
import { applySecretPatch } from '../src/shared/repositories.js'

describe('repository provider strategies', () => {
  it('preserves deployment path and explicit port when normalizing sites', () => {
    expect(normalizeBaseUrl('https://Code.Example:443/git/', 'https://github.com')).toBe(
      'https://code.example:443/git',
    )
    expect(normalizeBaseUrl('', 'https://github.com')).toBe('https://github.com')
  })

  it('canonicalizes repository names and keeps sites isolated in conflict keys', () => {
    expect(canonicalRepoName('/Acme/Project.git')).toBe('Acme/Project')
    expect(repositoryKey('gitea', 'https://a.example/git', 'Acme/Project')).not.toBe(
      repositoryKey('gitea', 'https://b.example/git', 'Acme/Project'),
    )
    expect(repositoryKey('gitea', 'https://a.example/git', 'Acme/Project')).toBe(
      repositoryKey('gitea', 'https://a.example/git', 'acme/project'),
    )
  })

  it('checks Gitea user, repository and push permission without exposing token in URL', async () => {
    const calls: string[] = []
    const access = await giteaStrategy.checkAccess(
      { provider: 'gitea', baseUrl: 'https://gitea.example/git', repo: 'acme/project', branch: 'main' },
      'secret-token',
      async (url, init) => {
        calls.push(`${url}|${init.headers.authorization}`)
        if (url.endsWith('/user')) return { status: 200, json: { login: 'alice' } }
        return { status: 200, json: { permissions: { push: true } } }
      },
    )
    expect(access).toMatchObject({ ok: true, user: 'alice', repository: 'acme/project', canPush: true })
    expect(calls).toEqual([
      'https://gitea.example/git/api/v1/user|token secret-token',
      'https://gitea.example/git/api/v1/repos/acme/project|token secret-token',
    ])
    expect(calls.every((call) => !call.includes('?') && !call.includes('secret-token/'))).toBe(true)
  })

  it('retains secrets for blank edits and only clears explicitly', () => {
    expect(applySecretPatch('old', { value: '' })).toBe('old')
    expect(applySecretPatch('old', {})).toBe('old')
    expect(applySecretPatch('old', { clear: true })).toBeNull()
    expect(applySecretPatch(null, { value: ' next ' })).toBe('next')
    expect(applySecretPatch('old', { value: ' new-token ', clear: false })).toBe('new-token')
  })
})
