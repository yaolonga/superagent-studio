// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { at, click, field, find, mount, remount, tab, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

it('requires a separate opt-in for branch CI, keeps literal arguments and clears a previously saved recipe', async () => {
  at({ page: 'settings', query: { group: 'execution' } })
  await mount()
  await click(zh.ciTrialConfigure)
  expect(find(zh.ciTrialEnable).getAttribute('aria-checked')).toBe('false')
  await click(tab('Gitea'))
  await type(field<HTMLInputElement>(zh.ciTrialBaseUrl), 'https://git.example.com/team')
  await click(tab('GitHub'))
  expect(text()).not.toContain(zh.ciTrialBaseUrl)

  const image = `acme/ci@sha256:${'a'.repeat(64)}`
  const argv = ['/usr/bin/node', '--test', 'path with spaces']
  for (const [name, value] of [[zh.ciTrialRepository, 'acme/widgets'], [zh.ciTrialBranch, 'main'], [zh.ciTrialCheck, 'lint'],
    [zh.ciTrialTimeout, '30'], [zh.ciTrialMirror, '/srv/ci/widgets.git'], [zh.ciTrialImage, image]] as const) {
    await type(field<HTMLInputElement>(name), value)
  }
  await type(field<HTMLTextAreaElement>(zh.ciTrialArgv), argv.join('\n'))
  await click(zh.save)
  expect(server.settings.executor.ciTrial).toEqual({ enabled: false, origin: { provider: 'github', repository: 'acme/widgets' },
    branch: 'main', check: 'lint', timeoutSeconds: 30, argv, docker: { image, mirror: '/srv/ci/widgets.git' } })

  await remount(en)
  expect(field<HTMLTextAreaElement>(en.ciTrialArgv).value).toBe(argv.join('\n'))
  await click(en.ciTrialEnable)
  await click(en.save)
  expect(server.settings.executor.ciTrial?.enabled).toBe(true)
  await remount()
  expect(find(zh.ciTrialEnable).getAttribute('aria-checked')).toBe('true')
  await click(zh.ciTrialClear)
  await click(zh.save)
  expect(server.settings.executor.ciTrial).toBeUndefined()
  await remount()
  expect(text()).toContain(zh.ciTrialConfigure)
})
