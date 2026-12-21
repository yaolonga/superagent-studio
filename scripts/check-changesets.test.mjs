import assert from 'node:assert/strict'
import test from 'node:test'

import {
  manifestChangedBeyondVersion,
  isVersionedRelease,
  missingChangesetPackages,
  packagesDeclaredByChangeset,
  packagesForChangedPaths,
} from './check-changesets.mjs'

test('maps published implementation changes to their public packages', () => {
  const packages = packagesForChangedPaths([
    'packages/studio/src/server/index.ts',
    'packages/agent-host/src/host.ts',
    'packages/superagent/prompts/worker.md',
    'packages/contracts/src/remote-protocol.ts',
    'packages/core/src/engine.ts',
  ])

  assert.deepEqual([...packages].sort(), [
    '@superagent-studio/agent-host',
    '@superagent-studio/studio',
  ])
})

test('ignores tests and repository documentation', () => {
  const packages = packagesForChangedPaths([
    'packages/studio/tests/bootstrap-node.test.ts',
    'packages/studio/docs/cli.md',
    'docs/publishing.md',
  ])

  assert.deepEqual([...packages], [])
})

test('does not require a Changeset for a version-only manifest change', () => {
  assert.equal(
    manifestChangedBeyondVersion(
      '{"name":"@superagent-studio/studio","version":"0.3.0"}',
      '{"name":"@superagent-studio/studio","version":"0.4.0"}',
    ),
    false,
  )
})

test('accepts a versioned release when the package changelog records the new version', () => {
  assert.equal(
    isVersionedRelease(
      '{"version":"0.3.0"}',
      '{"version":"0.3.1"}',
      '# @superagent-studio/studio\n\n## 0.3.1\n\n### Patch Changes\n',
    ),
    true,
  )
})

test('does not treat a version or changelog change alone as a completed release', () => {
  assert.equal(isVersionedRelease('{"version":"0.3.1"}', '{"version":"0.3.1"}', '## 0.3.1'), false)
  assert.equal(isVersionedRelease('{"version":"0.3.0"}', '{"version":"0.3.1"}', '## 0.3.0'), false)
})

test('requires a Changeset for a manifest dependency change', () => {
  assert.equal(
    manifestChangedBeyondVersion(
      '{"name":"@superagent-studio/studio","version":"0.3.0","dependencies":{"ws":"8.23.2"}}',
      '{"name":"@superagent-studio/studio","version":"0.3.0","dependencies":{"ws":"8.24.0"}}',
    ),
    true,
  )
})

test('reads quoted package entries from Changeset frontmatter', () => {
  const quote = String.fromCharCode(34)
  const content = [
    '---',
    quote + '@superagent-studio/studio' + quote + ': minor',
    quote + '@superagent-studio/agent-host' + quote + ': patch',
    '---',
    'Release notes.',
  ].join('\n')

  assert.deepEqual([...packagesDeclaredByChangeset(content)].sort(), [
    '@superagent-studio/agent-host',
    '@superagent-studio/studio',
  ])
})

test('reports each public package missing from the changed Changesets', () => {
  assert.deepEqual(
    missingChangesetPackages(
      new Set(['@superagent-studio/studio', '@superagent-studio/agent-host']),
      new Set(['@superagent-studio/studio']),
    ),
    ['@superagent-studio/agent-host'],
  )
})

test('accepts a generated package release record in place of its consumed Changeset', () => {
  assert.deepEqual(
    missingChangesetPackages(
      new Set(['@superagent-studio/studio', '@superagent-studio/agent-host']),
      new Set(),
      new Set(['@superagent-studio/studio']),
    ),
    ['@superagent-studio/agent-host'],
  )
})
