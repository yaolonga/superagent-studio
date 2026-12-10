/**
 * Deterministic canonical JSON hashing shared across `TargetResolver`, `LocalProviderCatalog`, and `AgentHost`
 * so runtime `configRevision` digests match planned `StartSpec.target.configRevision` digests regardless of object key order (`R17`).
 */
import { createHash } from 'node:crypto'
import type { Digest } from '../../contracts/hosted.ts'

export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key]
      if (v !== undefined) out[key] = canonicalizeJson(v)
    }
    return out
  }
  return value
}

export function canonicalDigest(value: unknown): Digest {
  return createHash('sha256').update(JSON.stringify(canonicalizeJson(value ?? null))).digest('hex')
}
