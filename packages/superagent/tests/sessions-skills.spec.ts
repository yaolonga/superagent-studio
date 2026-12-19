import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope, scopeParentOf } from '@deepseek-ai/dsh-scope'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { z } from 'zod'
import { Sessions, type SessionsHost } from '../src/app/sessions.ts'
import { createDshWorkerPolicy } from '../src/execution/builtin-dsh/worker-sessions.ts'
import { defaultPrompts, type PromptVersion } from '../src/app/prompts.ts'
import { skillEnvPendingDir, skillEnvTools, SKILL_ENV_GUIDANCE } from '../src/app/tools/skill-env.ts'
import type { Ticket } from '@superagent-studio/core'
import { SettingsSchema } from '../src/policy.ts'

describe('Session skill bindings', () => {
  it('refreshes enabled Source skills when configuration changes at the same prompt revision', () => {
    let dingtalkEnabled = false
    const registrations = new Map<string, { name: string; content: string }>()
    const scope = { skills: { register: (skill: { name: string; content: string }) => {
      registrations.set(skill.name, skill)
      return () => { registrations.delete(skill.name) }
    } } } as unknown as Context
    const version: PromptVersion = { revision: 4, previousRevision: 3, savedAt: '', source: 'panel', config: defaultPrompts() }
    const bind = Sessions.prototype as unknown as { bindSkills: (binding: object, version: PromptVersion) => void }
    const sessions = Object.create(Sessions.prototype) as { host: { prompts: { skills: () => [string, string][] } } }
    sessions.host = { prompts: { skills: () => dingtalkEnabled
      ? [['dingtalk', 'Bundled DingTalk instructions.']]
      : [['github', 'Bundled GitHub instructions.']] } }
    const binding: { scope: Context; skills?: { revision: number; fingerprint: string; dispose: () => void } } = { scope }

    bind.bindSkills.call(sessions, binding, version)
    expect([...registrations.keys()]).toEqual(['dsh-superagent-github'])
    dingtalkEnabled = true
    bind.bindSkills.call(sessions, binding, version)

    expect([...registrations.keys()]).toEqual(['dsh-superagent-dingtalk'])
    expect(registrations.get('dsh-superagent-dingtalk')!.content).toContain('Bundled DingTalk instructions.')
  })
})

describe('Worker subagent skill environment', () => {
  const directories: string[] = []
  afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }) })

  async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'sessions-skill-env-'))
    directories.push(dir)
    const stateDir = join(dir, 'state'), workspace = join(dir, 'work'), moved = join(dir, 'moved')
    for (const directory of [stateDir, workspace, moved]) mkdirSync(directory)
    const file = join(stateDir, 'skill-env.json')
    writeFileSync(file, JSON.stringify({ skills: { demo: [{ key: 'DEMO_TOKEN', type: 'secret', value: 'fixture-token' }] } }))
    const ctx = new Context()
    const sections = new Set<{ text: unknown }>()
    ctx.reflect.provide('systemPrompt', {
      tools: () => () => {},
      section: (section: { text: unknown }) => { sections.add(section); return () => { sections.delete(section) } },
    })
    ctx.reflect.provide('skills', { register: () => () => {} })
    const tools = new ToolRuntime(ctx)
    const preset = {}
    const presetScope = createScope(ctx, preset)
    for (const name of ['bash', 'skill', 'read', 'read_image', 'job_output', 'job_list', 'job_kill', 'orchestrator_route']) presetScope.ctx.tools.register({
      name, description: name, parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}),
    })
    const agents = new Map<string, Agent>()
    ctx.reflect.provide('agents', agents)
    let ticket = { id: 'ticket-1', execution: { directory: workspace }, assignments: [], inputs: [] } as unknown as Ticket
    const settings = SettingsSchema.parse({ executor: { blockedCommands: ['blocked-fixture'] } })
    const values = new Map<string, unknown>()
    const version: PromptVersion = { revision: 0, previousRevision: 0, savedAt: '', source: 'panel', config: defaultPrompts() }
    const spawn = vi.fn((_spec: { cwd: string; env?: Record<string, string | undefined> }) => ({ done: Promise.resolve({ exitCode: 0, signal: null }), collected: {
      stdout: { readFrom: () => ({ text: 'fixture-token done', nextOffset: 18, lossy: false }) },
      stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
    } }))
    let repositoryMatches = true
    const controlTools = vi.fn(() => [{ name: 'orchestrator_report', description: 'report', schema: z.object({}), execute: async () => ({}) }])
    const ownerIds: (string | undefined)[] = []
    const host = {
      context: ctx, stateDir, skillEnvFile: file, masterId: 'master', lifetime: new AbortController().signal,
      store: { tickets: { get: (id: string) => id === ticket.id ? ticket : undefined }, settings: () => settings,
        get: (key: string) => values.get(key), set: (key: string, value: unknown) => values.set(key, value), keys: () => [] },
      prompts: { current: () => version, skills: () => [], compose: () => '## Policy\n\nPolicy ends here.' },
      effects: { handle: () => {} }, health: { set: () => {} }, closing: () => false, environment: () => [],
      repositoryMatches: () => repositoryMatches,
      tools: controlTools,
      skillTools: (owner?: Ticket) => {
        ownerIds.push(owner?.id)
        return skillEnvTools({ file, stateDir, subprocess: { spawn } as unknown as SubprocessRuntime,
          lifetime: new AbortController().signal }, owner ? 'worker' : 'orchestrator',
        () => owner?.id === ticket.id ? ticket.execution?.directory : undefined)
      },
      workerPolicy: createDshWorkerPolicy(),
    } as unknown as SessionsHost
    const decorate = (sessions: Sessions, agent: Agent) => (sessions as unknown as { decorate(agent: Agent): Promise<void> }).decorate(agent)
    const makeAgent = (id: string, parentSession?: string): Agent => {
      const agent = { id, session: { header: { parentSession }, snapshotEvents: () => [] }, status: 'idle' } as unknown as Agent
      // As DSH composeFrom does, join the child to the shared preset, not to its parent Agent.
      Object.assign(agent, { ctx: createScope(ctx, agent, { parent: preset }).ctx })
      agents.set(id, agent)
      return agent
    }
    const worker = makeAgent('worker-ticket-1')
    const child = makeAgent('child', worker.id)
    const sessions = new Sessions(host)
    await decorate(sessions, worker)
    const call = (agent: Agent, name: string, args: unknown = {}) => tools.execute({
      callId: 'fixture-call' as never, agent, name, arguments: args, signal: new AbortController().signal,
    })
    return { sessions, host, agents, tools, sections, spawn, controlTools, ownerIds, worker, child, preset, file, workspace, moved,
      decorate, makeAgent, call, end: () => { ticket = { ...ticket, ended: { by: 'human', outcome: 'stopped', at: '' } } as Ticket },
      move: () => { ticket = { ...ticket, execution: { ...ticket.execution!, directory: moved } } },
      mismatch: () => { repositoryMatches = false } }
  }

  it('registers only skill tools on children and grandchildren, using the owning Ticket workspace and live guards', async () => {
    const f = await fixture()
    try {
      await f.decorate(f.sessions, f.child)
      const grandchild = f.makeAgent('grandchild', f.child.id)
      await f.decorate(f.sessions, grandchild)
      expect(scopeParentOf(f.child)).toBe(f.preset)
      for (const agent of [f.child, grandchild]) {
        expect(f.tools.schemas(agent).map(tool => tool.name).sort()).toEqual([
          'bash', 'job_kill', 'job_list', 'job_output', 'read', 'read_image', 'run_skill_command', 'skill', 'skill_env',
        ])
        expect(f.tools.get('orchestrator_report', agent)).toBeUndefined()
        expect(f.tools.get('orchestrator_route', agent)).toBeUndefined()
      }
      expect(f.controlTools).toHaveBeenCalledTimes(1)
      expect(f.ownerIds).toEqual(['ticket-1', 'ticket-1', 'ticket-1'])
      expect([...f.sections].filter(section => section.text === SKILL_ENV_GUIDANCE)).toHaveLength(2)
      expect(await f.call(f.child, 'skill_env')).toMatchObject({ value: { skills: { demo: [{ key: 'DEMO_TOKEN', configured: true }] } } })
      expect(await f.call(grandchild, 'run_skill_command', { command: 'echo done', skills: ['demo'] }))
        .toMatchObject({ value: { stdout: '[REDACTED] done' } })
      expect(f.spawn.mock.calls[0]?.[0]).toMatchObject({ cwd: f.workspace, env: { DEMO_TOKEN: 'fixture-token' } })
      f.move()
      await f.call(f.child, 'run_skill_command', { command: 'echo done' })
      expect(f.spawn.mock.calls.at(-1)?.[0]).toMatchObject({ cwd: f.moved })
      for (const args of [{ command: `cat "${f.file}"` }, { command: 'blocked-fixture' }]) {
        expect(await f.call(f.child, 'run_skill_command', args)).toMatchObject({ isError: true })
      }
      expect(f.spawn).toHaveBeenCalledTimes(2)
      f.mismatch()
      expect(await f.call(f.child, 'skill_env')).toMatchObject({ isError: true })
      f.end()
      expect(await f.call(grandchild, 'run_skill_command', { command: 'echo done' })).toMatchObject({ isError: true })
      expect(f.spawn).toHaveBeenCalledTimes(2)
    } finally { f.sessions.dispose() }
  })

  it('protects future pending files for orchestrator, worker and child through the real tool pipeline', async () => {
    const f = await fixture()
    try {
      const master = f.makeAgent('master')
      await f.decorate(f.sessions, master)
      await f.decorate(f.sessions, f.child)
      const pending = skillEnvPendingDir(f.file)
      for (const agent of [master, f.worker, f.child]) {
        const base = agent === master ? f.host.stateDir! : f.workspace
        const glob = relative(base, join(pending, '*.tmp'))
        for (const command of [`cat "${join(pending, 'save.tmp')}"`, `cat ${glob}`]) {
          expect(await f.call(agent, 'run_skill_command', { command })).toMatchObject({ isError: true })
        }
        expect(await f.call(agent, 'read', { file_path: relative(base, join(pending, 'save.tmp')) }))
          .toMatchObject({ isError: true })
      }
      expect(f.spawn).not.toHaveBeenCalled()
    } finally { f.sessions.dispose() }
  })

  it('releases child registrations and restores them once when managed Sessions are recreated', async () => {
    const f = await fixture()
    await f.decorate(f.sessions, f.child)
    await f.decorate(f.sessions, f.child)
    expect(f.ownerIds).toEqual(['ticket-1', 'ticket-1'])
    f.sessions.dispose()
    expect(f.tools.get('skill_env', f.child)).toBeUndefined()
    expect([...f.sections].filter(section => section.text === SKILL_ENV_GUIDANCE)).toHaveLength(0)
    // A directly restored child can recover its Ticket from the durable worker Session id even before the worker loads.
    f.agents.delete(f.worker.id)
    const restored = new Sessions(f.host)
    try {
      await f.decorate(restored, f.child)
      expect(f.tools.get('run_skill_command', f.child)).toBeDefined()
      expect(await f.call(f.child, 'skill_env')).toMatchObject({ value: { skills: { demo: [{ configured: true }] } } })
      expect([...f.sections].filter(section => section.text === SKILL_ENV_GUIDANCE)).toHaveLength(1)
    } finally { restored.dispose() }
    expect(f.tools.get('run_skill_command', f.child)).toBeUndefined()
  })
})
