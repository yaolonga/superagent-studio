import { describe, expect, it } from 'vitest'
import { retainRecentProjectFrames } from '../src/web/app/project-frame-cache'

describe('project frame cache', () => {
  it('moves the active project to the front and bounds mounted frames', () => {
    expect(retainRecentProjectFrames(['alpha', 'beta', 'gamma'], 'delta',
      ['alpha', 'beta', 'gamma', 'delta'], 3)).toEqual(['delta', 'alpha', 'beta'])
  })

  it('drops stopped or removed projects without disturbing the order of survivors', () => {
    expect(retainRecentProjectFrames(['alpha', 'beta', 'gamma'], undefined, ['alpha', 'gamma']))
      .toEqual(['alpha', 'gamma'])
  })

  it('does not retain a current project that cannot open a frame', () => {
    expect(retainRecentProjectFrames(['alpha', 'beta'], 'offline', ['alpha', 'beta']))
      .toEqual(['alpha', 'beta'])
  })
})
