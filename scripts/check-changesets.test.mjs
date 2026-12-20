import assert from 'node:assert/strict'
import test from 'node:test'

import {
  manifestChangedBeyondVersion,
  missingChangesetPackages,
  packagesDeclaredByChangeset,
  packagesForChangedPaths,
} from './check-changesets.mjs'

test('maps published implementation changes to their public packages', () => {
  const packages = packagesForChangedPaths([
    'packages/manager/src/server/index.ts',
    'packages/agent-host/src/host.ts',
    'packages/superagent/prompts/worker.md',
    'packages/contracts/src/remote-protocol.ts',
    'packages/core/src/engine.ts',
  ])

  assert.deepEqual([...packages].sort(), [
    '@superagent-studio/agent-host',
    '@superagent-studio/manager',
  ])
})

test('ignores tests and repository documentation', () => {
  const packages = packagesForChangedPaths([
    'packages/manager/tests/bootstrap-node.test.ts',
    'packages/manager/docs/cli.md',
    'docs/publishing.md',
  ])

  assert.deepEqual([...packages], [])
})

test('does not require a Changeset for a version-only manifest change', () => {
  assert.equal(
    manifestChangedBeyondVersion(
      '{"name":"@superagent-studio/manager","version":"0.3.0"}',
      '{"name":"@superagent-studio/manager","version":"0.4.0"}',
    ),
    false,
  )
})

test('requires a Changeset for a manifest dependency change', () => {
  assert.equal(
    manifestChangedBeyondVersion(
      '{"name":"@superagent-studio/manager","version":"0.3.0","dependencies":{"ws":"8.23.2"}}',
      '{"name":"@superagent-studio/manager","version":"0.3.0","dependencies":{"ws":"8.24.0"}}',
    ),
    true,
  )
})

test('reads quoted package entries from Changeset frontmatter', () => {
  const quote = String.fromCharCode(34)
  const content = [
    '---',
    quote + '@superagent-studio/manager' + quote + ': minor',
    quote + '@superagent-studio/agent-host' + quote + ': patch',
    '---',
    'Release notes.',
  ].join('\n')

  assert.deepEqual([...packagesDeclaredByChangeset(content)].sort(), [
    '@superagent-studio/agent-host',
    '@superagent-studio/manager',
  ])
})

test('reports each public package missing from the changed Changesets', () => {
  assert.deepEqual(
    missingChangesetPackages(
      new Set(['@superagent-studio/manager', '@superagent-studio/agent-host']),
      new Set(['@superagent-studio/manager']),
    ),
    ['@superagent-studio/agent-host'],
  )
})
