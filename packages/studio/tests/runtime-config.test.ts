import { afterEach, describe, expect, it, vi } from 'vitest'
import { ROOT_DIR_NAME, resolveRuntimeRoot } from '../src/server/infra/config.js'

afterEach(() => vi.unstubAllEnvs())

describe('Studio runtime root', () => {
  it('honors an explicit CLI root before the Studio-specific override', () => {
    vi.stubEnv('SUPERAGENT_STUDIO_HOME', '/env/studio')

    expect(resolveRuntimeRoot('/home/demo', '/cli/root')).toBe('/cli/root')
    expect(resolveRuntimeRoot('/home/demo')).toBe('/env/studio')
  })

  it.each([
    ['SUPERAGENT_MANAGER_ROOT', '/home/demo/.dsh-superagent-manager'],
    ['DSH_SAM_ROOT', '/home/demo/.dsh-superagent-manager'],
    ['DSH_SA_BASE', '/home/demo/.dsh-super-agent-manager'],
  ])('ignores legacy root environment variable %s and always defaults to Studio', (variable, value) => {
    vi.stubEnv('SUPERAGENT_STUDIO_HOME', '')
    vi.stubEnv(variable, value)

    expect(resolveRuntimeRoot('/home/demo')).toBe(`/home/demo/${ROOT_DIR_NAME}`)
  })
})
