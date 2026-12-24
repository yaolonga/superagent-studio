/** Reuse stable completed turns so polling a new message does not re-render old transcript content. */
export function reuseCompletedTurns<T extends { key: string; status: string; signature: string }>(
  next: T[],
  previous: readonly T[],
): T[] {
  const previousByKey = new Map(previous.map(turn => [turn.key, turn]))
  return next.map(turn => {
    const old = previousByKey.get(turn.key)
    return old && turn.status !== 'running' && old.signature === turn.signature ? old : turn
  })
}
