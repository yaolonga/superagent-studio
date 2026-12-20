const STUDIO_RELEASE_PREFIX = /^(?:superagent-studio|manager)@/i

/** Normalize the formal `superagent-studio@vX.Y.Z` release label or a pure job version. */
export function normalizeStudioVersion(value: string): string {
  return value.trim().replace(STUDIO_RELEASE_PREFIX, '').replace(/^v/i, '')
}

export function areSameStudioVersion(left: string, right: string): boolean {
  const normalizedLeft = normalizeStudioVersion(left)
  return Boolean(normalizedLeft) && normalizedLeft === normalizeStudioVersion(right)
}

export function formatStudioVersion(value: string): string {
  const normalized = normalizeStudioVersion(value)
  return normalized ? `v${normalized}` : value
}
