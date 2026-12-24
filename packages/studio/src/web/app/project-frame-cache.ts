/** Keep only the most recently used project panels mounted. Each frame owns a full DSH UI runtime. */
export function retainRecentProjectFrames(
  previous: readonly string[],
  current: string | undefined,
  availableNames: readonly string[],
  limit = 3,
): string[] {
  const available = new Set(availableNames)
  const next = current && available.has(current)
    ? [current, ...previous.filter(name => name !== current && available.has(name))]
    : previous.filter(name => available.has(name))
  return next.slice(0, Math.max(0, limit))
}
