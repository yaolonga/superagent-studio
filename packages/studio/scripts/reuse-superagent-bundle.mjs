import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readPackageArchive } from '../src/server/services/updates/packages/archive.ts'

// Source builds only: compare the actual runtime files, not tar order, mtimes or the current Git HEAD.
// A hit keeps the original archive and its provenance together. Studio still checks the installed runtime.
export function canReuseBundle(output, identity, candidate) {
  try {
    const manifestPath = join(output, 'dsh-superagent.manifest.json')
    const archivePath = join(output, 'dsh-superagent.tar.gz')
    const manifestInfo = lstatSync(manifestPath)
    const archiveInfo = lstatSync(archivePath)
    if (!manifestInfo.isFile() || manifestInfo.size > 8192 || !archiveInfo.isFile() ||
        !archiveInfo.size || archiveInfo.size > 64 * 1024 * 1024) return false
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const { commit, createdAt } = manifest
    if (commit !== null && (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit))) return false
    if (typeof createdAt !== 'string' || new Date(createdAt).toISOString() !== createdAt) return false
    const prior = readFileSync(archivePath)
    if (!isDeepStrictEqual(manifest, {
      ...identity, commit, createdAt, archiveBytes: prior.length,
      archiveSha256: createHash('sha256').update(prior).digest('hex'),
    })) return false
    const entries = readPackageArchive(prior, 'runtime')
    const files = new Map(entries.map(file => [file.path, file]))
    const next = readPackageArchive(candidate, 'runtime')
    return next.length === files.size && next.every(({ path, mode, data }) => {
      const existing = files.get(path)
      return existing?.mode === mode && existing.data.equals(data)
    })
  } catch {
    // A missing, malformed or unsupported prior bundle must never suppress the new build.
    return false
  }
}
