import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { tarFixture } from './fixtures.js'

const { canReuseBundle } = await import(new URL('../../../scripts/reuse-superagent-bundle.mjs', import.meta.url).href)
const identity = { schema: 1, studioVersion: '1.0.0', pluginName: 'dsh-superagent', pluginVersion: '0.2.0' }
const client = { name: './lib/client.js', content: 'client' }
const command = { name: './scripts/dsh-superagent', mode: 0o755, content: 'command' }
const entries = [client, command]
let root: string

function fixture(archive = tarFixture(entries), overrides = {}) {
  root = mkdtempSync(join(tmpdir(), 'studio-bundle-reuse-'))
  writeFileSync(join(root, 'dsh-superagent.tar.gz'), archive)
  writeFileSync(join(root, 'dsh-superagent.manifest.json'), JSON.stringify({
    ...identity, commit: 'a'.repeat(40), createdAt: '2025-01-01T00:00:00.000Z',
    archiveBytes: archive.length, archiveSha256: createHash('sha256').update(archive).digest('hex'), ...overrides,
  }))
}

afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })

it('reuses unchanged files across tar ordering and path-prefix changes', () => {
  fixture()
  expect(canReuseBundle(root, identity, tarFixture([command, { ...client, name: 'lib/client.js' }]))).toBe(true)
})

it('rebuilds for changed files, permissions or package versions', () => {
  fixture()
  for (const files of [
    [{ ...client, name: './lib/other.js' }, command], [{ ...client, content: 'edited' }, command],
    [client, { ...command, mode: 0o644 }], [client], [...entries, { name: './locale/zh.json' }],
  ]) expect(canReuseBundle(root, identity, tarFixture(files))).toBe(false)
  for (const field of ['studioVersion', 'pluginVersion']) {
    expect(canReuseBundle(root, { ...identity, [field]: '2.0.0' }, tarFixture(entries))).toBe(false)
  }
})

it.each([{ archiveBytes: 1 }, { archiveSha256: 'b'.repeat(64) }, { createdAt: 'bad' }, { extra: true }])(
  'rejects inconsistent manifest %j', override => {
    fixture(undefined, override)
    expect(canReuseBundle(root, identity, tarFixture(entries))).toBe(false)
  },
)

it('rejects a corrupt archive even if its checksum matches the manifest', () => {
  const invalid = Buffer.from('not a tar archive')
  fixture(invalid)
  expect(canReuseBundle(root, identity, invalid)).toBe(false)
})
