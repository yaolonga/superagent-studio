/** Built-in DSH worker & subagent session policy: tool restrictions, prompt/skill binding, preset repair, and subagent scoping. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import { liveTicket, type Ticket } from '@superagent-studio/core'
import { mandateInstructions } from '../application/messages.ts'
import { ticketOfSession } from '../application/ticket-execution.ts'
import { SKILL_ENV_GUIDANCE } from '../../app/tools/skill-env.ts'
import { WORKER_PRESET, type SessionBinding, type SessionDecorateHelpers, type WorkerSessionPolicy } from '../../app/sessions.ts'

/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents, and the MCP tools (`mcp__*`) the profile mounted. It gets no other tool the profile has, whenever it was registered:
 * none that asks or shows a person something, changes the profile, schedules work or starts goals outside the worker slots,
 * the pause and a person's hold, starts or messages other Sessions, or edits documents.
 */
const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
/** Prefix of the tools `@deepseek-ai/dsh-mcp-client` registers, written `mcp__<server>__<tool>`; the host profile chooses which MCP servers exist. */
const MCP_TOOL_PREFIX = 'mcp__'

function workOnly(agent: Agent, ticketId: string, helpers: SessionDecorateHelpers): (() => void)[] {
  const { host } = helpers
  const parent = scopeParentOf(agent)
  // MCP tools are mounted per profile, so they are found among the tools this scope inherits rather than listed here; only
  // names the parent scope resolves are passed on, since `restrict` refuses a name it does not know.
  const mcp = agent.ctx.tools.schemas(parent).map(schema => schema.name).filter(name => name.startsWith(MCP_TOOL_PREFIX) && agent.ctx.tools.get(name, parent))
  const allow = [...new Set([...WORK_TOOLS.filter(name => agent.ctx.tools.get(name, parent)), ...mcp])]
  return [agent.ctx.tools.restrict({ allow }), agent.ctx.tools.guard(execution => {
    const current = host.store.tickets.get(ticketId)
    if (!current || !liveTicket(current)) return 'Ticket ended; new work needs a new authorized ticket'
    const issue = host.authorizationIssue?.(current)
    if (issue) return issue
    if (host.repositoryMatches?.(current) === false) return 'Ticket repository is unknown or differs from this Profile; resume it in its original Profile or create a new ticket'
    return helpers.guardCall(agent, 'worker', current, execution)
  })]
}

function limitSubagent(agent: Agent, helpers: SessionDecorateHelpers): boolean {
  const { host, context } = helpers
  let parent = agent.session.header.parentSession
  // Up the subagents' parents to the worker, which are loaded while their subagents run.
  for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
    parent = context.agents.get(parent)?.session.header.parentSession
  }
  const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
  const ticket = ticketId === undefined ? undefined : host.store.tickets.get(ticketId)
  if (!ticket) return false
  // DSH joins children to the parent's preset, not to the parent's own tool scope.
  // Register only the controlled skill tools locally and retain the owning Ticket's guards.
  const binding: SessionBinding = { disposers: workOnly(agent, ticket.id, helpers), subagent: true }
  helpers.attach(agent, binding)
  helpers.registerTools(agent, binding, host.skillTools?.(ticket) ?? [])
  if (host.skillEnvFile) binding.disposers.push(agent.ctx.systemPrompt.section({
    name: 'dsh-superagent-skill-environment', order: 9998, interpolate: false, text: SKILL_ENV_GUIDANCE,
  }))
  return true
}

/** Creates the built-in DSH worker & subagent decoration policy injected into control-plane `Sessions`. */
export function createDshWorkerPolicy(): WorkerSessionPolicy {
  return {
    presetFor(sessionId, store) {
      const ticketId = ticketOfSession(sessionId)
      return ticketId && store.tickets.get(ticketId) ? WORKER_PRESET : undefined
    },
    async decorate(agent, helpers) {
      const { host, context } = helpers
      const ticketId = ticketOfSession(agent.id)
      const ticket = ticketId === undefined ? undefined : host.store.tickets.get(ticketId)
      if (!ticket) return limitSubagent(agent, helpers)
      const binding: SessionBinding = { disposers: [] }
      helpers.attach(agent, binding)
      helpers.recordModelRetry(agent)
      binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: systemCtx => {
        const version = helpers.promptFor(agent, (systemCtx as { signal?: unknown }).signal !== undefined)
        const current = host.store.tickets.get(ticket.id)
        const composed = host.prompts.compose(version.config, 'worker', current ? host.environment(current) : undefined)
        const checks = current?.coverage ? `\nRead ticket/${ticket.id}/coverage before updating its checklist or reporting ready.` : ''
        return `[dsh-superagent prompt revision ${version.revision}]\n${host.skillEnvFile ? `${SKILL_ENV_GUIDANCE}\n` : ''}${composed}\n${current ? mandateInstructions(current.mandate) : ''}${checks}`
      } }))
      const skillScope = agent.ctx.inject(['skills'], (scope: Context) => {
        binding.scope = scope
        binding.skills = undefined
        helpers.bindSkills(binding, host.prompts.current())
      })
      binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { context.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
      await skillScope
      if (!helpers.isBound(agent, binding)) return true
      helpers.registerTools(agent, binding, [...host.tools(agent, ticket), ...(host.skillTools?.(ticket) ?? [])])
      binding.disposers.push(...workOnly(agent, ticket.id, helpers))
      return true
    },
  }
}
