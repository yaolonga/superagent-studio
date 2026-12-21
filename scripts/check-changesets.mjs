import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageNames = {
  studio: '@superagent-studio/studio',
  agentHost: '@superagent-studio/agent-host',
}

const packageManifestTargets = new Map([
  ['packages/studio/package.json', [packageNames.studio]],
  ['packages/agent-host/package.json', [packageNames.agentHost]],
  ['packages/superagent/package.json', [packageNames.studio]],
  ['packages/contracts/package.json', [packageNames.studio, packageNames.agentHost]],
  ['packages/core/package.json', [packageNames.studio]],
])

const releaseRecords = [
  { name: packageNames.studio, manifest: 'packages/studio/package.json', changelog: 'packages/studio/CHANGELOG.md' },
  { name: packageNames.agentHost, manifest: 'packages/agent-host/package.json', changelog: 'packages/agent-host/CHANGELOG.md' },
]

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stableValue(value[key])]),
    )
  }
  return value
}

export function manifestChangedBeyondVersion(beforeText, afterText) {
  try {
    const before = JSON.parse(beforeText)
    const after = JSON.parse(afterText)
    delete before.version
    delete after.version
    return JSON.stringify(stableValue(before)) !== JSON.stringify(stableValue(after))
  } catch {
    return true
  }
}

export function packagesForChangedPaths(paths) {
  const required = new Set()
  const add = (...packages) => packages.forEach((name) => required.add(name))

  for (const path of paths) {
    if (packageManifestTargets.has(path)) continue

    if (/^packages\/studio\/(?:src|scripts|templates|assets)\//.test(path)) {
      add(packageNames.studio)
    } else if (/^packages\/studio\/(?:tsup|vite)\.config\./.test(path)) {
      add(packageNames.studio)
    } else if (/^packages\/agent-host\/src\//.test(path)) {
      add(packageNames.agentHost)
    } else if (/^packages\/superagent\/(?:src|prompts|skills|locale)\//.test(path)) {
      add(packageNames.studio)
    } else if (path === 'packages/superagent/cordis.patch.yml' || path === 'packages/superagent/scripts/dsh-superagent') {
      add(packageNames.studio)
    } else if (/^packages\/contracts\/src\//.test(path)) {
      add(packageNames.studio, packageNames.agentHost)
    } else if (/^packages\/core\/src\//.test(path)) {
      add(packageNames.studio)
    }
  }

  return required
}

export function packagesDeclaredByChangeset(content) {
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? ''
  const normalized = frontmatter
    .replaceAll(String.fromCharCode(34), '')
    .replaceAll(String.fromCharCode(39), '')
  const packageLine = /^\s*(@superagent-studio\/studio|@superagent-studio\/agent-host)\s*:\s*(?:patch|minor|major)\s*$/gm
  const declared = new Set()
  for (const match of normalized.matchAll(packageLine)) declared.add(match[1])
  return declared
}

export function missingChangesetPackages(required, declared, released = new Set()) {
  return [...required].filter((name) => !declared.has(name) && !released.has(name)).sort()
}

export function isVersionedRelease(previousManifest, currentManifest, changelog) {
  let previousVersion = null
  let currentVersion
  try {
    previousVersion = previousManifest ? JSON.parse(previousManifest).version ?? null : null
    currentVersion = JSON.parse(currentManifest).version
  } catch {
    return false
  }
  return typeof currentVersion === 'string'
    && currentVersion !== previousVersion
    && changelog.split(/\r?\n/).some((line) => line.trim() === ['##', currentVersion].join(' '))
}

function gitText(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim()
}

function packageManifestChanges(baseRef, changedPaths) {
  const required = new Set()
  for (const path of changedPaths) {
    const targets = packageManifestTargets.get(path)
    if (!targets) continue

    let beforeText
    let afterText
    try {
      beforeText = gitText(['show', baseRef + ':' + path])
      afterText = readFileSync(path, 'utf8')
    } catch {
      targets.forEach((name) => required.add(name))
      continue
    }

    if (manifestChangedBeyondVersion(beforeText, afterText)) {
      targets.forEach((name) => required.add(name))
    }
  }
  return required
}

export function checkChangesetCoverage(baseRef) {
  if (!baseRef) throw new Error('Set CHANGESET_BASE_SHA to the pull request base commit.')

  const changedPaths = gitText(['diff', '--name-only', '--no-renames', baseRef + '...HEAD'])
    .split(/\r?\n/)
    .filter(Boolean)
  const required = packagesForChangedPaths(changedPaths)
  for (const name of packageManifestChanges(baseRef, changedPaths)) required.add(name)

  const released = new Set()
  for (const record of releaseRecords) {
    if (!changedPaths.includes(record.manifest) || !changedPaths.includes(record.changelog)) continue
    let previousManifest = null
    try {
      previousManifest = gitText(['show', [baseRef, record.manifest].join(':')])
    } catch {
      // A new public package has no manifest in the base revision.
    }
    if (isVersionedRelease(previousManifest, readFileSync(record.manifest, 'utf8'), readFileSync(record.changelog, 'utf8'))) {
      released.add(record.name)
    }
  }

  if (required.size === 0) return { changed: [], missing: [] }

  const changesetPaths = changedPaths.filter(
    (path) => path.startsWith('.changeset/') && path.endsWith('.md') && path !== '.changeset/README.md',
  )
  const declared = new Set()
  for (const path of changesetPaths) {
    try {
      for (const name of packagesDeclaredByChangeset(readFileSync(path, 'utf8'))) declared.add(name)
    } catch {
      // Changesets CLI reports malformed or deleted records in its own status check.
    }
  }

  const missing = missingChangesetPackages(required, declared, released)
  return { changed: [...required].sort(), missing }
}

function main() {
  const eventPath = process.env.GITHUB_EVENT_PATH
  const eventBase = eventPath ? JSON.parse(readFileSync(eventPath, 'utf8')).pull_request?.base?.sha : undefined
  const baseRef = process.env.CHANGESET_BASE_SHA ?? process.argv[2] ?? eventBase
  const result = checkChangesetCoverage(baseRef)
  if (result.missing.length > 0) {
    console.error('Missing Changeset entries for: ' + result.missing.join(', '))
    console.error('Add a .changeset/*.md file that declares each affected public package.')
    process.exitCode = 1
    return
  }
  if (result.changed.length > 0) {
    console.log('Changeset coverage passed for: ' + result.changed.join(', '))
  } else {
    console.log('No public package implementation changes require a Changeset.')
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main()
