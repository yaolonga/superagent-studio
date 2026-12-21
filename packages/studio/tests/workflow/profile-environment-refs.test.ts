import { beforeEach, describe, expect, it, vi } from 'vitest'
import { layout } from '../../src/server/infra/config.js'

/** 只替换文件系统和服务进程边界，调用真实保存服务、绑定、变量合并及渲染。 */
const disk = vi.hoisted(() => {
  const files = new Map<string, string>()
  const dirs = new Set<string>()
  const links = new Map<string, string>()
  const mkdir = (path: string) => {
    let current = path
    while (current) {
      dirs.add(current)
      const slash = current.lastIndexOf('/')
      if (slash <= 0) break
      current = current.slice(0, slash)
    }
  }
  const write = (path: string, text: string) => {
    mkdir(path.slice(0, path.lastIndexOf('/')))
    files.set(path, text)
  }
  const entries = (parent: string) => {
    const prefix = `${parent}/`
    const children = [...new Set([...dirs, ...files.keys(), ...links.keys()])].filter(
      (path) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'),
    )
    return children.map((path) => ({
      name: path.slice(prefix.length),
      isDirectory: () => dirs.has(path),
      isFile: () => files.has(path),
      isSymbolicLink: () => links.has(path),
    }))
  }
  return { files, dirs, links, mkdir, write, entries }
})

vi.mock('../../src/server/infra/dsh-client.js', () => ({
  readProject: (name: string) =>
    JSON.parse(disk.files.get(`/isolated/projects/${name}/project.json`) || '{}'),
  readOverlay: () => ({ port: 3456 }),
  listDir: disk.entries,
  readLiveSkillEnvFile: async () => undefined,
  resolveProfileSkillEnvPaths: (name: string) => ({
    stateDir: `/isolated/projects/${name}/state`,
    skillEnvFile: `/isolated/projects/${name}/state/credentials/skill-env.json`,
  }),
}))
vi.mock('../../src/server/infra/exec.js', () => ({
  PROJECTS: '/isolated/projects',
  PATHS: {
    ...layout('/isolated'),
    skillsDir: '/isolated/skills',
    mcpsDir: '/isolated/mcps',
    bin: '/isolated/bin',
    dshHome: '/isolated/dsh-home',
  },
  run: vi.fn(),
  proxyEnv: () => ({}),
  isPortListening: () => false,
}))
vi.mock('../../src/server/infra/runtime.js', () => ({
  toRuntimePath: (path: string) => path,
  rtExists: (path: string) => disk.files.has(path) || disk.dirs.has(path) || disk.links.has(path),
  rtListDir: disk.entries,
  rtReadText: (path: string) => disk.files.get(path) || '',
  rtReadJson: (path: string) => (disk.files.has(path) ? JSON.parse(disk.files.get(path)!) : undefined),
  rtReadBuffer: (path: string) => Buffer.from(disk.files.get(path) || ''),
  rtWriteText: disk.write,
  rtWriteTextAtomic: disk.write,
  rtMkdir: disk.mkdir,
  rtChmod: () => {},
  rtIsSymlink: (path: string) => disk.links.has(path),
  rtReadLink: (path: string) => disk.links.get(path) || null,
  rtSymlink: (target: string, link: string) => {
    disk.links.set(link, target)
  },
  rtRemoveFileSync: (path: string) => {
    disk.links.delete(path)
    disk.files.delete(path)
  },
  rtRemoveTree: async (path: string) => {
    for (const key of disk.files.keys())
      if (key === path || key.startsWith(`${path}/`)) disk.files.delete(key)
    disk.dirs.delete(path)
  },
  rtStat: () => ({ mtimeMs: 1 }),
  toHostPath: (path: string) => path,
  RUNTIME_HOME: '/isolated/home',
  IS_WIN_HOST: false,
  USES_WSL: false,
}))
vi.mock('../../src/server/services/workflow-apply.js', () => ({
  syncExecutorPrepareRuntime: vi.fn(async () => true),
  applyWorkflowTemplateTransactional: vi.fn(),
}))
vi.mock('../../src/server/services/release/service.js', () => ({
  withProfileWorkflowMutation: (_name: string, action: () => Promise<unknown>) => action(),
}))
vi.mock('../../src/server/services/mcp-probe.js', () => ({ runMcpProbe: vi.fn() }))

import { readProject } from '../../src/server/infra/dsh-client.js'
import { getProfileMcpsState } from '../../src/server/services/mcps/bindings.js'
import {
  saveProfileMcpsConfig,
  saveProfileSharedEnv,
  saveProfileSkillsConfig,
} from '../../src/server/services/profile/environment.js'
import { getProfileSkillsState } from '../../src/server/services/skills/bindings.js'

const projectDir = '/isolated/projects/demo'
const deps = {
  ensureScript: vi.fn(),
  serviceAction: vi.fn(async () => ({ ok: true })),
  waitReady: vi.fn(async () => true),
}

beforeEach(() => {
  vi.clearAllMocks()
  disk.files.clear()
  disk.dirs.clear()
  disk.links.clear()
  disk.write(
    `${projectDir}/project.json`,
    JSON.stringify({
      repository: { provider: 'github', baseUrl: 'https://github.com', repo: 'org/app', branch: 'dev' },
      executorType: 'claude-code',
      skills: ['example'],
      mcps: ['example-mcp'],
      sharedEnv: [{ key: 'SHARED_TOKEN', type: 'secret', value: 'shared-secret' }],
      skillEnvRefs: { example: { TOKEN: 'SHARED_TOKEN' } },
      mcpEnvRefs: { 'example-mcp': { TOKEN: 'SHARED_TOKEN' } },
    }),
  )
  disk.write('/isolated/skills/example/SKILL.md', '---\nname: example\ndescription: test skill\n---\n')
  disk.write(
    '/isolated/skills/example/skill.json',
    JSON.stringify({
      id: 'example',
      name: 'Example',
      env: [{ key: 'TOKEN', label: 'Token', type: 'secret', required: true }],
    }),
  )
  disk.write(
    '/isolated/mcps/example-mcp.json',
    JSON.stringify({
      id: 'example-mcp',
      name: 'Example MCP',
      serverName: 'example',
      transport: 'stdio',
      command: 'example-mcp',
      envTemplate: { TOKEN: '{{TOKEN}}' },
      env: [{ key: 'TOKEN', label: 'Token', type: 'secret', required: true }],
    }),
  )
})

describe('配置页取消共享变量引用的真实保存链', () => {
  it('技能和 MCP 改回独立填写后使用各自的 Token，并允许删除旧共享变量', async () => {
    await expect(saveProfileSharedEnv('demo', { sharedEnv: [] }, deps)).rejects.toThrow('取消引用')

    await saveProfileSkillsConfig(
      'demo',
      {
        skills: ['example'],
        skillEnv: { example: { TOKEN: 'independent-skill-secret' } },
        skillEnvRefs: {},
      },
      deps,
    )
    expect(readProject('demo').skillEnvRefs).toEqual({})
    expect(getProfileSkillsState('demo').skillEnvRefs).toEqual({})
    expect(disk.files.get(`${projectDir}/skills.env`)).toContain("export TOKEN='independent-skill-secret'")
    expect(
      JSON.parse(disk.files.get(`${projectDir}/state/credentials/skill-env.json`)!).skills.example[0].value,
    ).toBe('independent-skill-secret')
    await expect(saveProfileSharedEnv('demo', { sharedEnv: [] }, deps)).rejects.toThrow('取消引用')

    await saveProfileMcpsConfig(
      'demo',
      {
        mcps: ['example-mcp'],
        mcpEnv: { 'example-mcp': { TOKEN: 'independent-mcp-secret' } },
        mcpEnvRefs: {},
      },
      deps,
    )
    expect(readProject('demo').mcpEnvRefs).toEqual({})
    expect(getProfileMcpsState('demo').mcpEnvRefs).toEqual({})
    expect(JSON.parse(disk.files.get(`${projectDir}/mcp.json`)!).mcpServers.example.env.TOKEN).toBe(
      'independent-mcp-secret',
    )

    await saveProfileSharedEnv('demo', { sharedEnv: [] }, deps)
    expect(readProject('demo').sharedEnv).toEqual([])
    const runtimeEnv = disk.files.get(`${projectDir}/skills.env`)!
    expect(runtimeEnv).toContain("export TOKEN='independent-skill-secret'")
    expect(runtimeEnv).toContain("export DSH_MCP_EXAMPLE_MCP_TOKEN='independent-mcp-secret'")
    expect(runtimeEnv).not.toContain('shared-secret')
    expect(deps.serviceAction).not.toHaveBeenCalled()
  })

  it.each([
    ['foo-bar', 'TOKEN', 'foo_bar', 'TOKEN'],
    ['foo-bar', 'TOKEN', 'foo', 'BAR_TOKEN'],
  ])(
    '拒绝 MCP 变量冲突 %s.%s / %s.%s，且不改任何运行时产物',
    async (firstId, firstKey, secondId, secondKey) => {
      for (const [id, key] of [
        [firstId, firstKey],
        [secondId, secondKey],
      ]) {
        disk.write(
          `/isolated/mcps/${id}.json`,
          JSON.stringify({
            id,
            serverName: id,
            transport: 'stdio',
            command: 'example-mcp',
            env: [{ key, label: key, type: 'secret' }],
          }),
        )
      }
      disk.write(`${projectDir}/machine.patch.yml`, '- id: existing-plugin\n')
      disk.write(`${projectDir}/skills.env`, "export OLD_ENV='preserved'\n")
      disk.write(
        `${projectDir}/mcp.json`,
        JSON.stringify({ mcpServers: { existing: { command: 'existing' } } }),
      )
      const before = { files: [...disk.files], dirs: [...disk.dirs], links: [...disk.links] }
      await expect(
        saveProfileMcpsConfig(
          'demo',
          {
            mcps: [firstId, secondId],
            mcpEnv: {
              [firstId]: { [firstKey]: 'first-server-secret' },
              [secondId]: { [secondKey]: 'second-server-secret' },
            },
            mcpEnvRefs: {},
          },
          deps,
        ),
      ).rejects.toThrow('使用相同运行时变量')
      expect({ files: [...disk.files], dirs: [...disk.dirs], links: [...disk.links] }).toEqual(before)
      expect(deps.serviceAction).not.toHaveBeenCalled()
    },
  )

  it('省略 refs 的旧调用保持已保存的共享引用', async () => {
    await saveProfileSkillsConfig('demo', { skills: ['example'] }, deps)
    await saveProfileMcpsConfig('demo', { mcps: ['example-mcp'] }, deps)
    expect(readProject('demo').skillEnvRefs).toEqual({ example: { TOKEN: 'SHARED_TOKEN' } })
    expect(readProject('demo').mcpEnvRefs).toEqual({ 'example-mcp': { TOKEN: 'SHARED_TOKEN' } })
    expect(disk.files.get(`${projectDir}/skills.env`)).toContain("export TOKEN='shared-secret'")
    expect(JSON.parse(disk.files.get(`${projectDir}/mcp.json`)!).mcpServers.example.env.TOKEN).toBe(
      'shared-secret',
    )
  })
})
