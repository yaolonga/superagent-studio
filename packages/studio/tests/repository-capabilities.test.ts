import { describe, expect, it } from 'vitest'
import { detectRepositoryCapabilities } from '../src/server/services/repositories/capabilities'

describe('repository capability detection', () => {
  it('reads field descriptors from the management settings API', () => {
    const result = detectRepositoryCapabilities(
      {
        sources: [
          {
            id: 'github',
            kind: 'github',
            installed: true,
            revision: 4,
            fields: [{ key: 'provider' }, { key: 'baseUrl' }, { key: 'token' }],
            value: { enabled: true, config: { provider: 'github' } },
            facts: {},
          },
        ],
      },
      'gitea',
    )
    expect(result).toMatchObject({
      installed: true,
      supported: true,
      canRead: true,
      canPush: true,
      revision: 4,
    })
  })

  it('requires an upgrade when Gitea fields are absent', () => {
    const result = detectRepositoryCapabilities(
      { sources: [{ id: 'github', installed: true, fields: [] }] },
      'gitea',
    )
    expect(result.supported).toBe(false)
    expect(result.detail).toContain('升级')
  })

  it('marks deployment subpaths unsupported without an explicit capability fact', () => {
    const result = detectRepositoryCapabilities(
      {
        sources: [
          {
            id: 'github',
            installed: true,
            fields: [{ key: 'provider' }, { key: 'baseUrl' }, { key: 'token' }],
          },
        ],
      },
      'gitea',
    )
    expect(result.supported).toBe(true)
    expect(result.subpathSupported).toBe(false)
  })
})
