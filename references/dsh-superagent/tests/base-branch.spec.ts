import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveBaseBranch } from '../src/infra/base-branch.ts'

describe('resolveBaseBranch', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('prefers explicit configuration over environment variable and trims whitespace', () => {
    vi.stubEnv('DSH_SUPERAGENT_BASE_BRANCH', 'staging')
    expect(resolveBaseBranch('  dev  ')).toBe('dev')
  })

  it('falls back to DSH_SUPERAGENT_BASE_BRANCH when configured branch is empty or whitespace', () => {
    vi.stubEnv('DSH_SUPERAGENT_BASE_BRANCH', '  release/next  ')
    expect(resolveBaseBranch(undefined)).toBe('release/next')
    expect(resolveBaseBranch('   ')).toBe('release/next')
  })

  it('returns empty string when neither configured branch nor environment variable is set', () => {
    vi.stubEnv('DSH_SUPERAGENT_BASE_BRANCH', '   ')
    expect(resolveBaseBranch('')).toBe('')
    expect(resolveBaseBranch(undefined)).toBe('')
  })
})
