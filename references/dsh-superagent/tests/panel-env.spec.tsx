// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { click, find, mount, tab, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

it('displays skill environment variables with secrets masked, allows editing and saving, and shows execution variables', async () => {
  server.skillEnv = {
    file: '/srv/dsh-superagent/credentials/skill-env.json',
    revision: 'initial',
    skills: {
      deploy: [
        { key: 'DEPLOY_TOKEN', label: 'Deploy Token', type: 'secret', configured: true },
        { key: 'DEPLOY_REGION', label: 'Region', type: 'text', value: 'cn-hangzhou' },
      ],
    },
    execution: [
      { key: 'DSH_SUPERAGENT_BASE_BRANCH', value: 'dev', owner: 'github', description: { zh: '目标基准分支', en: 'Target base branch' } },
    ],
  }
  await mount()
  await click(tab(zh['tab.settings']))
  await click(find(zh['settingsGroup.env'], '.dt-settings-link'))

  const page = text()
  expect(page).toContain('/srv/dsh-superagent/credentials/skill-env.json')
  expect(page).toContain(zh.envConfigured)
  expect(page).toContain('DSH_SUPERAGENT_BASE_BRANCH')
  expect(page).toContain('dev')

  // Click Edit on the DEPLOY_REGION row, update its value, add a new skill group, then save.
  const editButtons = Array.from(document.querySelectorAll('button')).filter(el => el.textContent === '编辑')
  await click(editButtons[1]!)
  const regionInput = Array.from(document.querySelectorAll('input')).find(el => el.value === 'cn-hangzhou')!
  await type(regionInput, 'us-west-2')
  const newSkillInput = document.querySelector(`input[placeholder="${zh.envNewSkillPlaceholder}"]`) as HTMLInputElement
  await type(newSkillInput, 'notify')
  await click(find(zh.envAddSkill, 'button'))
  await click(find(zh.save, 'button'))

  expect(server.requests.some(req => req.method === 'PUT' && req.path === 'skill-env')).toBe(true)
  expect(server.skillEnv!.skills.deploy).toEqual([
    { key: 'DEPLOY_TOKEN', label: 'Deploy Token', type: 'secret', configured: true },
    { key: 'DEPLOY_REGION', label: 'Region', type: 'text', value: 'us-west-2' },
  ])
  expect(server.skillEnv!.skills.notify).toEqual([])
})

it('keeps the original secret identity through renames and uses the saved revision for the next edit', async () => {
  server.skillEnv = {
    file: '/manifest.json', revision: 'initial', execution: [],
    skills: { deploy: [{ key: 'OLD_TOKEN', label: 'Token', type: 'secret', configured: true }] },
  }
  await mount()
  await click(tab(zh['tab.settings']))
  await click(find(zh['settingsGroup.env'], '.dt-settings-link'))
  await click(find('编辑', 'button'))
  await type(document.querySelector(`input[placeholder="${zh.envKeyPlaceholder}"]`)!, 'INTERMEDIATE_TOKEN')
  await type(document.querySelector(`input[placeholder="${zh.envKeyPlaceholder}"]`)!, 'NEW_TOKEN')
  await click(find(zh.save, 'button'))

  const first = server.requests.find(req => req.method === 'PUT' && req.path === 'skill-env')!
  expect(first.body).toEqual({ baseRevision: 'initial', skills: { deploy: [
    { key: 'NEW_TOKEN', label: 'Token', type: 'secret', keepSecret: true, previousKey: 'OLD_TOKEN' },
  ] } })
  expect(server.skillEnv!.skills.deploy).toEqual([{ key: 'NEW_TOKEN', label: 'Token', type: 'secret', configured: true }])
  expect(text()).toContain('NEW_TOKEN')
  expect(text()).not.toContain('OLD_TOKEN')

  await click(find('编辑', 'button'))
  await type(document.querySelector(`input[placeholder="${zh.envLabelPlaceholder}"]`)!, 'Renamed token')
  await click(find(zh.save, 'button'))
  const saves = server.requests.filter(req => req.method === 'PUT' && req.path === 'skill-env')
  expect(saves[1]!.body).toEqual({ baseRevision: 'initial:saved', skills: { deploy: [
    { key: 'NEW_TOKEN', label: 'Renamed token', type: 'secret', keepSecret: true, previousKey: 'NEW_TOKEN' },
  ] } })
})

it('retains an outdated draft without advancing its revision on refresh and refuses to overwrite newer settings', async () => {
  server.skillEnv = {
    file: '/manifest.json', revision: 'initial', execution: [],
    skills: { deploy: [{ key: 'REGION', label: 'Region', type: 'text', value: 'east' }] },
  }
  await mount()
  await click(tab(zh['tab.settings']))
  await click(find(zh['settingsGroup.env'], '.dt-settings-link'))
  await click(find('编辑', 'button'))
  await type(document.querySelector(`input[placeholder="${zh.envValuePlaceholder}"]`)!, 'my-region')

  server.skillEnv = { ...server.skillEnv!, revision: 'changed-elsewhere', skills: {
    deploy: [{ key: 'REGION', label: 'Region', type: 'text', value: 'west' }],
    notify: [{ key: 'ENABLED', label: '', type: 'boolean', value: true }],
  } }
  await click(find(zh.envRefresh, 'button'))
  expect((document.querySelector(`input[placeholder="${zh.envValuePlaceholder}"]`) as HTMLInputElement).value).toBe('my-region')
  await click(find(zh.save, 'button'))

  const request = server.requests.find(req => req.method === 'PUT' && req.path === 'skill-env')!
  expect(request.body).toMatchObject({ baseRevision: 'initial' })
  expect(server.skillEnv!.skills.deploy![0]!.value).toBe('west')
  expect(server.skillEnv!.skills.notify).toHaveLength(1)
  expect(text()).toContain(zh.envConflict)
  expect((find(zh.save, 'button') as HTMLButtonElement).disabled).toBe(true)
  expect((document.querySelector(`input[placeholder="${zh.envValuePlaceholder}"]`) as HTMLInputElement).value).toBe('my-region')
  await type(document.querySelector(`input[placeholder="${zh.envValuePlaceholder}"]`)!, 'still-mine')
  expect(text()).toContain(zh.envConflict)
  expect((find(zh.save, 'button') as HTMLButtonElement).disabled).toBe(true)

  await click(find(zh.envReloadDraft, 'button'))
  expect(text()).toContain('west')
  expect(text()).toContain('notify')
  expect(text()).not.toContain(zh.envConflict)
  await click(find('编辑', 'button'))
  await type(document.querySelector(`input[placeholder="${zh.envValuePlaceholder}"]`)!, 'final-region')
  await click(find(zh.save, 'button'))
  const saves = server.requests.filter(req => req.method === 'PUT' && req.path === 'skill-env')
  expect(saves[1]!.body).toMatchObject({ baseRevision: 'changed-elsewhere' })
  expect(server.skillEnv!.skills.deploy![0]!.value).toBe('final-region')
  expect(server.skillEnv!.skills.notify).toHaveLength(1)
})
