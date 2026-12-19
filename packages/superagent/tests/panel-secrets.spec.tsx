// @vitest-environment jsdom
/** Credential drafts never reveal saved values or persist replacements in browser storage. */
import { act } from 'react'
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { at, click, field, find, mount, remount, settle, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const key = 'dsh-superagent/draft/master/source:github'
function gitea() {
  server.settings.sources.github!.config = { ...server.settings.sources.github!.config,
    provider: 'gitea', baseUrl: 'https://git.example', token: 'saved-pat' }
  at({ page: 'settings', query: { group: 'source' } })
}
async function save() {
  await act(async () => { document.getElementById('dt-source-github')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  await settle()
}

it('keeps saved credentials write-only, persists ordinary edits without secrets, and replaces from memory', async () => {
  gitea(); await mount()
  const input = field<HTMLInputElement>('访问令牌')
  expect(input.type).toBe('password'); expect(input.value).toBe('')
  await type(input, 'replacement-pat')
  await type(field<HTMLInputElement>('监听的仓库'), 'acme/other')
  expect(sessionStorage.getItem(key)).not.toContain('replacement-pat')
  expect(sessionStorage.getItem(key)).not.toContain('saved-pat')
  await remount()
  expect(field<HTMLInputElement>('访问令牌').value).toBe('')
  expect(field<HTMLInputElement>('监听的仓库').value).toBe('acme/other')
  await type(field<HTMLInputElement>('访问令牌'), 'replacement-pat')
  await save()
  expect(server.settings.sources.github!.config.token).toBe('replacement-pat')
  expect(sessionStorage.getItem(key)).toBeNull()
})

it('removes a credential only with its explicit checkbox and removes legacy cached credentials', async () => {
  gitea()
  const saved = { enabled: true, config: { ...server.settings.sources.github!.config } }
  sessionStorage.setItem(key, JSON.stringify({ base: saved, value: { ...saved, config: { ...saved.config, pollSeconds: 120 } }, revision: 0 }))
  await mount()
  expect(field<HTMLInputElement>('访问令牌').value).toBe('')
  expect(sessionStorage.getItem(key)).not.toContain('saved-pat')
  await save()
  expect(server.settings.sources.github!.config.token).toBe('saved-pat')
  await click(find(zh.secretRemove, 'label'))
  await save()
  expect(server.requests.filter(request => request.path === 'settings/source:github').at(-1)).toMatchObject({
    body: { value: { config: { token: { clear: true } } } },
  })
  expect(server.settings.sources.github!.config.token).toBe('')
})
