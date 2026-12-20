import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeProfileProviders } from '../src/server/services/catalog'

const SHARED = `- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: beta
    model: b-1

- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      alpha:
        displayName: Alpha
        api: openai-completions
        baseURL: https://alpha.example/v1
        models:
          - id: a-1
            name: a-1
      beta:
        displayName: Beta
        apiKeyEnv: BETA_API_KEY
        api: openai-completions
        baseURL: https://beta.example/v1
      gamma:
        displayName: Gamma
        api: openai-completions
        baseURL: https://gamma.example/v1
`

const OVERLAY = `# Project p1
- id: webserver
  config:
    host: 127.0.0.1
    port: 3999
- id: dsh-superagent-feishu
  disabled: false
`

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'sam-providers-'))
  mkdirSync(join(root, 'config'), { recursive: true })
  mkdirSync(join(root, 'data', 'projects', 'p1'), { recursive: true })
  writeFileSync(join(root, 'config', 'models.patch.yml'), SHARED)
  const overlay = join(root, 'data', 'projects', 'p1', 'machine.patch.yml')
  writeFileSync(overlay, OVERLAY)
  return { root, overlay }
}

describe('writeProfileProviders', () => {
  it('copies only the selected shared providers plus the one in use', () => {
    const { root, overlay } = setup()
    expect(writeProfileProviders(root, 'p1', ['alpha'], 'beta')).toEqual(['alpha', 'beta'])
    const text = readFileSync(overlay, 'utf8')
    expect(text).toContain('- id: dsh-superagent-feishu\n  disabled: false\n- id: llm-pi-ai\n  config:\n    providers:\n      alpha:')
    expect(text).toContain('        baseURL: https://alpha.example/v1')
    expect(text).toContain('      beta:\n        displayName: Beta\n        apiKeyEnv: BETA_API_KEY')
    expect(text).not.toContain('gamma')
  })

  it('replaces an earlier selection instead of appending another row', () => {
    const { root, overlay } = setup()
    writeProfileProviders(root, 'p1', ['alpha', 'gamma'], null)
    writeProfileProviders(root, 'p1', ['gamma'], null)
    const text = readFileSync(overlay, 'utf8')
    expect(text.match(/- id: llm-pi-ai/g)).toHaveLength(1)
    expect(text).toContain('gamma:')
    expect(text).not.toContain('alpha:')
  })

  it('removes the row when every provider is synced', () => {
    const { root, overlay } = setup()
    writeProfileProviders(root, 'p1', ['alpha'], null)
    expect(writeProfileProviders(root, 'p1', null)).toBeNull()
    expect(readFileSync(overlay, 'utf8')).toBe(OVERLAY)
  })

  it('writes an empty provider map when nothing is selected', () => {
    const { root, overlay } = setup()
    expect(writeProfileProviders(root, 'p1', [], null)).toEqual([])
    expect(readFileSync(overlay, 'utf8')).toContain('- id: llm-pi-ai\n  config:\n    providers: {}\n')
  })

  it('ignores names that are not shared providers', () => {
    const { root } = setup()
    expect(writeProfileProviders(root, 'p1', ['missing', 'gamma'], 'also-missing')).toEqual(['gamma'])
  })
})
