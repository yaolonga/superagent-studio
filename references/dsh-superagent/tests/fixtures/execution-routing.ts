import type { ExecutorRouting } from '../../src/policy.ts'

/** A profile with one explicitly selected local or remote worker. */
export function hostedRouting(providerId: string, nodeId = 'self'): ExecutorRouting {
  const id = `${nodeId === 'self' ? 'local' : 'remote'}-${providerId}`
  return {
    schemaVersion: 1,
    defaultTargetId: id,
    targets: [{ id, kind: 'hosted-agent', providerId, nodeId, strategy: { kind: 'fixed' } }],
    rules: [],
  }
}
