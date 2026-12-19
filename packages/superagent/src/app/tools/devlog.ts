/** Shared `devlog_add` and `devlog_recall` tools for orchestrator and worker Sessions. */
import { z } from 'zod'
import type { Ticket } from '@superagent-studio/core'
import type { DevlogStore } from '../devlog.ts'
import type { Tool } from './tool.ts'

const defineTool = <S extends z.ZodType>(definition: {
  name: string
  description: string
  schema: S
  execute: (args: z.infer<S>, signal: AbortSignal) => Promise<unknown>
}): Tool => definition as unknown as Tool

export function devlogTools(
  devlog: Pick<DevlogStore, 'add' | 'recall' | 'amend' | 'addDecision' | 'activeDecisions'>,
  ticket?: Pick<Ticket, 'id' | 'execution'>,
): Tool[] {
  const worktreeDir = ticket?.execution?.directory
  return [
    defineTool({
      name: 'devlog_add',
      description: 'Record a cross-ticket devlog entry with tags, touched files, summary, and optional lesson.',
      schema: z.object({
        slug: z.string().trim().min(3).max(80).describe('2-10 lowercase kebab-case words, e.g. fix-auth-retry.'),
        hook: z.string().trim().min(1).max(200).describe('One-line summary naming the change, decision, or pitfall.'),
        tags: z.array(z.string().trim().min(1).max(50)).min(1).max(12).describe('Specific tags for subject, module, and area.'),
        files: z.array(z.string().trim().min(1).max(300)).max(30).default([]).describe('Touched file paths.'),
        summary: z.string().trim().min(1).max(2000).describe('What changed, why, and any pitfalls.'),
        lesson: z.string().trim().min(1).max(500).optional().describe('Optional reusable rule or pitfall to avoid next time.'),
      }).strict(),
      execute: async args => devlog.add({ ...args, ...(ticket ? { ticketId: ticket.id } : {}) }, worktreeDir),
    }),
    defineTool({
      name: 'devlog_recall',
      description: 'Search historical devlog entries by subject keywords or file paths before modifying familiar code.',
      schema: z.object({
        term: z.string().trim().max(200).optional().describe('Keywords or tags to match.'),
        files: z.array(z.string().trim().min(1).max(300)).max(20).optional().describe('File paths to look up.'),
        limit: z.number().int().min(1).max(10).default(5),
      }).strict(),
      execute: async args => ({ items: devlog.recall(args, worktreeDir) }),
    }),
    defineTool({
      name: 'devlog_amend',
      description: 'Append a one-line follow-up note to an existing devlog entry.',
      schema: z.object({
        slug: z.string().trim().min(3).max(80).describe('Existing devlog slug.'),
        line: z.string().trim().min(1).max(400).describe('One-line follow-up note.'),
      }).strict(),
      execute: async args => devlog.amend(args.slug, args.line),
    }),
    defineTool({
      name: 'decision_add',
      description: 'Record a durable architectural or convention decision linked to a devlog entry; use supersedes to replace an older decision seq.',
      schema: z.object({
        decision: z.string().trim().min(1).max(300).describe('What was decided, in one sentence.'),
        reasoning: z.string().trim().min(1).max(500).describe('Why it was decided.'),
        context_slug: z.string().trim().min(3).max(80).describe('Devlog slug holding the full context.'),
        supersedes: z.number().int().positive().optional().describe('Optional older decision seq replaced by this one.'),
      }).strict(),
      execute: async args => devlog.addDecision({
        decision: args.decision,
        reasoning: args.reasoning,
        contextSlug: args.context_slug,
        supersedes: args.supersedes,
      }),
    }),
  ]
}
