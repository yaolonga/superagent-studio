import { beforeEach, describe, expect, it, vi } from 'vitest'

const files = new Map<string, string>()
vi.mock('../../src/server/infra/runtime.js', () => ({
  rtExists: (path: string) => files.has(path),
  rtReadText: (path: string) => files.get(path) ?? '',
}))

import { SOURCE_BY_ID } from '../../src/shared/sources.js'
import { bundledSourceAvailable } from '../../src/server/services/sources/availability.js'

describe('bundled source availability', () => {
  beforeEach(() => files.clear())

  it('requires both the package export and the built entry file', () => {
    const packagePath = '/runtime/bundles/dsh-superagent/package.json'
    const entryPath = '/runtime/bundles/dsh-superagent/lib/feishu-watch.js'
    files.set(packagePath, JSON.stringify({ exports: { './feishu-watch': './lib/feishu-watch.js' } }))

    expect(bundledSourceAvailable('/runtime', SOURCE_BY_ID.feishu)).toBe(false)
    files.set(entryPath, '')
    expect(bundledSourceAvailable('/runtime', SOURCE_BY_ID.feishu)).toBe(true)
  })

  it('accepts a conditional export used by Node bundles', () => {
    files.set('/runtime/bundles/dsh-superagent/package.json', JSON.stringify({
      exports: { './dingtalk-watch': { node: { import: './lib/dingtalk-watch.js' } } },
    }))
    files.set('/runtime/bundles/dsh-superagent/lib/dingtalk-watch.js', '')

    expect(bundledSourceAvailable('/runtime', SOURCE_BY_ID.dingtalk)).toBe(true)
  })

  it('returns false for a missing or malformed bundle manifest', () => {
    expect(bundledSourceAvailable('/runtime', SOURCE_BY_ID.feishu)).toBe(false)
    files.set('/runtime/bundles/dsh-superagent/package.json', '{broken')
    expect(bundledSourceAvailable('/runtime', SOURCE_BY_ID.feishu)).toBe(false)
  })

  it('does not fall back to a file when an exports map omits the source entry', () => {
    files.set('/runtime/bundles/dsh-superagent/package.json', JSON.stringify({
      exports: { './other': './lib/other.js' },
    }))
    files.set('/runtime/bundles/dsh-superagent/lib/feishu-watch.js', '')

    expect(bundledSourceAvailable('/runtime', SOURCE_BY_ID.feishu)).toBe(false)
  })
})
