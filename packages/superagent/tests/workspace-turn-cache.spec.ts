import { expect, it } from 'vitest'
import { reuseCompletedTurns } from '../src/client/workspaces/turn-cache.ts'

it('reuses unchanged completed turns but replaces the changed or active turn', () => {
  const previous = [
    { key: 'old', status: 'done', signature: 'same', body: 'old turn' },
    { key: 'active', status: 'running', signature: 'v1', body: 'before' },
  ]
  const stable = { key: 'old', status: 'done', signature: 'same', body: 'new object, same content' }
  const changed = { key: 'active', status: 'running', signature: 'v2', body: 'after' }
  const next = reuseCompletedTurns([stable, changed], previous)

  expect(next[0]).toBe(previous[0])
  expect(next[1]).toBe(changed)
})

it('does not retain a turn while its tool or session status is changing', () => {
  const old = { key: 'turn', status: 'done', signature: 'finished', body: 'finished' }
  const next = { key: 'turn', status: 'running', signature: 'finished', body: 'finished' }
  expect(reuseCompletedTurns([next], [old])[0]).toBe(next)
})
