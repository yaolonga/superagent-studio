import { describe, expect, it } from 'vitest'
import type { ProfileDetailResponse } from '../../src/shared/types.js'
import { PROFILE_SOURCE_BY_ID } from '../../src/web/sources/strategies.js'

describe.each(['feishu', 'dingtalk'] as const)('%s 消息来源', id => {
  const strategy = PROFILE_SOURCE_BY_ID[id]
  const chats = [
    { chatId: 'oc_First', name: '项目群', listen: 'mentions' },
    { chatId: 'oc_Second', name: '值班群', listen: 'all' },
  ]
  const project = { [id]: { chats, identityRef: 'work', directMessages: false } }

  it('新建时把单群输入保存为列表', () => {
    const state = { ...strategy.defaultState(true), chatId: ' oc_First ', chatName: ' 项目群 ', identityRef: 'work' }
    expect(strategy.validate(state)).toBeNull()
    expect(strategy.buildSaveArgs(state).config).toMatchObject({ identityRef: 'work', chats: [chats[0]] })
  })

  it('离线时保留项目内的全部群，编辑一个群不覆盖另一个群', () => {
    const state = strategy.fromSourceData(project, null, true)
    expect(state).toMatchObject({ chatId: 'oc_First', chatName: '项目群', identityRef: 'work', chats })
    state.chats[1].name = '新名称'
    expect(strategy.buildSaveArgs(state).config.chats).toEqual([chats[0], { ...chats[1], name: '新名称' }])
  })

  it('在线群列表清空后，保存不会带回项目里的旧群', () => {
    const detail = { settings: { sources: [{ id, value: { config: { chats: [], directMessages: true } } }] } } as ProfileDetailResponse
    const state = strategy.fromSourceData(project, detail, true)
    expect(state).toMatchObject({ chats: [], chatId: '', chatName: '', directMessages: true })
    expect(strategy.buildSaveArgs(state).config.chats).toEqual([])
  })
})
