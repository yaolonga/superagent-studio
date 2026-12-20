import { describe, expect, it } from 'vitest'
import { extractStandardScope } from '../src/server/services/sources/types.js'

describe('multi-chat source scope', () => {
  it('keeps every configured chat while trimming and deduplicating metadata', () => {
    expect(
      extractStandardScope({
        chats: [{ chatId: 'oc_one' }, { chatId: ' oc_two ' }, { chatId: 'oc_one' }],
        directMessages: true,
        otherChats: 'mentions',
      }),
    ).toEqual({
      identityRef: 'default',
      chatIds: ['oc_one', 'oc_two'],
      directMessages: true,
      broad: true,
    })
  })

  it('leaves a cleared chat list empty even when stale properties exist on disk', () => {
    const source = { chats: [], chatId: 'oc_previous', chatIds: ['oc_stale'] }
    expect(extractStandardScope(source).chatIds).toEqual([])
  })

  it('preserves non-default identityRef when configured', () => {
    expect(
      extractStandardScope({
        identityRef: ' work-bot ',
        chats: [{ chatId: 'oc_work' }],
      }),
    ).toEqual({
      identityRef: 'work-bot',
      chatIds: ['oc_work'],
      directMessages: false,
      broad: false,
    })
  })
})
