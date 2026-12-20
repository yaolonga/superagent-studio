import { describe, expect, it } from 'vitest'
import { compareSemver, isDshCompatible } from '../src/server/services/updates.js'

describe('updates semver version wall', () => {
  it('orders prerelease lower than release and compares numeric prerelease tags', () => {
    expect(compareSemver('0.2.1-rc.3', '0.2.1')).toBeLessThan(0)
    expect(compareSemver('0.2.1-rc.10', '0.2.1-rc.2')).toBeGreaterThan(0)
    expect(compareSemver('0.2.2', '0.2.1')).toBeGreaterThan(0)
  })

  it('rejects prereleases on ^0.2.1 and fails closed on missing or invalid versions/ranges', () => {
    expect(isDshCompatible('0.2.1-rc.3', '^0.2.1')).toBe(false)
    expect(isDshCompatible('0.2.2-rc.1', '^0.2.1')).toBe(false)
    expect(isDshCompatible('0.2.1', '^0.2.1')).toBe(true)
    expect(isDshCompatible('0.2.5', '^0.2.1')).toBe(true)
    expect(isDshCompatible('0.3.0', '^0.2.1')).toBe(false)

    expect(isDshCompatible(null, '^0.2.1')).toBe(false)
    expect(isDshCompatible('0.2.1', null)).toBe(false)
    expect(isDshCompatible('not-a-version', '^0.2.1')).toBe(false)
    expect(isDshCompatible('0.2.1', 'weird-range')).toBe(false)
    expect(isDshCompatible('1.2.0', '>=1.0.0 <2.0.0')).toBe(true)
    expect(isDshCompatible('2.0.0', '>=1.0.0 <2.0.0')).toBe(false)
  })
})
