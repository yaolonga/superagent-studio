/** Shared headless agent prompt formatting and exit diagnostic helpers. */
import type { AgentOpenSpec, ExecutionTurn } from '../../contracts/hosted.ts'

export function formatExternalAgentTurnPrompt(spec: AgentOpenSpec['spec'], turn: ExecutionTurn, includeBrief: boolean): string {
  const parts: string[] = []
  if (includeBrief) {
    parts.push(`[dsh-superagent Ticket ${spec.brief.title}]`)
    for (const block of spec.brief.prompt.content) {
      if (block.kind === 'text' && block.text) parts.push(block.text)
    }
    if (spec.brief.skills.length) {
      parts.push('## Skills')
      for (const skill of spec.brief.skills) {
        parts.push(`### ${skill.name}\n${skill.content.map(c => c.kind === 'text' ? c.text : '').join('\n')}`)
      }
    }
    if (spec.brief.assignment) parts.push(`## Assignment\n${spec.brief.assignment}`)
    if (spec.brief.acceptanceCriteria.length) {
      parts.push(`## Acceptance Criteria\n${spec.brief.acceptanceCriteria.map(c => `- ${c}`).join('\n')}`)
    }
    parts.push('## Sandbox & Tools Note\nUse `dsh_worker` MCP tools (`orchestrator_read`, `orchestrator_ack`, `orchestrator_report`, `skill_env`, `run_skill_command`, etc.) for ticket coordination and skill credentials. Never inspect host state/credential directories directly. Do not leave background servers or processes running (such as `vite`, `mvn spring-boot:run`, `node`, or `java`): always stop any temporary test or screenshot servers before finishing.')
  } else if (turn.contextUpdate) {
    parts.push(`[Prompt update revision ${turn.contextUpdate.prompt.revision}]`)
    for (const block of turn.contextUpdate.prompt.content) {
      if (block.kind === 'text' && block.text) parts.push(block.text)
    }
  }
  if (turn.inputs.length) {
    parts.push('## Inputs')
    for (const input of turn.inputs) {
      const text = input.content.map(c => c.kind === 'text' ? c.text : c.kind === 'image' ? `[image:${c.path}]` : `[resource:${c.uri}]`).join('\n')
      parts.push(`[${input.source} #${input.ticketSeq} (${input.id})]\n${text}`)
    }
  }
  const text = parts.join('\n\n').trim()
  return text || `Continue working on ticket "${spec.brief.title}" from the current workspace, git history, and thread state. Report progress or completion with \`orchestrator_report\`.`
}

export function formatCliExitFailure(
  cliName: string,
  turnFailedMessage: string | undefined,
  stderrText: string,
  exitCode: number | null,
  noisePatterns: readonly RegExp[] = [],
): string {
  if (turnFailedMessage) return turnFailedMessage
  const lines = stderrText.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const nonNoise = noisePatterns.length
    ? lines.filter(l => !noisePatterns.some(pattern => pattern.test(l)))
    : lines
  const detail = (nonNoise.length ? nonNoise : lines).join('\n').slice(-1500)
  const exitLabel = `${cliName} exited with ${exitCode ?? 'signal'}`
  return detail ? `${exitLabel}: ${detail}` : exitLabel
}
