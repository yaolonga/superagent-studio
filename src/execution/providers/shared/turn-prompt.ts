/** Shared headless agent prompt formatting, image validation, and exit diagnostic helpers. */
import type { AgentOpenSpec, ExecutionCapabilities, ExecutionError, ExecutionInput, ExecutionTurn } from '../../contracts/hosted.ts'

export const MAX_TURN_IMAGES = 5

/** Returns deduplicated local image attachment paths across a turn's inputs in order. */
export function extractTurnImagePaths(inputs: readonly ExecutionInput[]): string[] {
  return [...new Set(inputs.flatMap(input => input.content.flatMap(block => block.kind === 'image' && block.path ? [block.path] : [])))]
}

/** Validates image capability support and per-turn image count limits before invoking an adapter or spawning a CLI (`R12`, `R21`). */
export function validateTurnImages(
  inputs: readonly ExecutionInput[],
  capabilities: ExecutionCapabilities,
  providerId: string,
  turnId: string,
): { ok: true; imagePaths: string[] } | { ok: false; error: ExecutionError } {
  const imagePaths = extractTurnImagePaths(inputs)
  if (imagePaths.length === 0) return { ok: true, imagePaths }
  if (capabilities.images.length === 0) {
    return {
      ok: false,
      error: {
        code: 'UNSUPPORTED_INPUT_IMAGES',
        message: `Provider "${providerId}" does not support image attachments in turn ${turnId}.`,
        phase: 'input',
        retryable: false,
      },
    }
  }
  if (imagePaths.length > MAX_TURN_IMAGES) {
    return {
      ok: false,
      error: {
        code: 'IMAGE_LIMIT_EXCEEDED',
        message: `Turn ${turnId} contains ${imagePaths.length} images, exceeding the maximum of ${MAX_TURN_IMAGES} supported per turn for provider "${providerId}".`,
        phase: 'input',
        retryable: false,
      },
    }
  }
  return { ok: true, imagePaths }
}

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
    const tools = spec.target.placement === 'remote'
      ? 'Use your native shell and tools inside the current execution-node worktree for Git, tests and previews. Use only the advertised `dsh_worker` MCP tools for Ticket coordination, input acknowledgement and reporting.'
      : 'Use `dsh_worker` MCP tools (`orchestrator_read`, `orchestrator_ack`, `orchestrator_report`, `skill_env`, `run_skill_command`, etc.) for ticket coordination and skill credentials.'
    parts.push(`## Sandbox & Tools Note\n${tools} Never inspect host state/credential directories directly. Do not leave background servers or processes running (such as \`vite\`, \`mvn spring-boot:run\`, \`node\`, or \`java\`): always stop any temporary test or screenshot servers before finishing.`)
  } else if (turn.contextUpdate) {
    parts.push(`[Prompt update revision ${turn.contextUpdate.prompt.revision}]`)
    for (const block of turn.contextUpdate.prompt.content) {
      if (block.kind === 'text' && block.text) parts.push(block.text)
    }
  }
  if (turn.inputs.length) {
    parts.push('## Inputs')
    for (const input of turn.inputs) {
      const text = input.content.map(c => c.kind === 'text' ? c.text : c.kind === 'resource' ? `[resource:${c.uri}]` : `[${c.kind}:${c.path}]`).join('\n')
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
  spawnError?: string,
): string {
  if (turnFailedMessage) return turnFailedMessage
  const lines = stderrText.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const nonNoise = noisePatterns.length
    ? lines.filter(l => !noisePatterns.some(pattern => pattern.test(l)))
    : lines
  const detail = (nonNoise.length ? nonNoise : lines).join('\n').slice(-1500)
  const exitLabel = spawnError ? `${cliName} spawn failed: ${spawnError}` : `${cliName} exited with ${exitCode ?? 'signal'}`
  return detail ? `${exitLabel}: ${detail}` : exitLabel
}
