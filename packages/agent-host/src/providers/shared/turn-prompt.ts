/** Shared headless agent prompt formatting, image validation, and exit diagnostic helpers. */
import type { AgentOpenSpec, ExecutionCapabilities, ExecutionError, ExecutionInput, ExecutionTurn } from '@superagent-studio/contracts/hosted'
function mandateInstructions(mandate: { strength: string }): string {
  return mandate.strength === 'inferred' ? 'This ticket has limited proactive authorization. Independently verify that it is a small change '
    + 'internal to one module within the accepted rule scope. If it requires public-interface or behavior changes, new interaction, product '
    + 'decisions or clarification, stop and report dropped; do not expand scope.' : ''
}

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

export function formatExternalAgentTurnPrompt(
  spec: AgentOpenSpec['spec'], turn: ExecutionTurn, includeBrief: boolean, ticketId?: string, purpose?: AgentOpenSpec['purpose'],
): string {
  if (purpose === 'model-test') {
    return turn.inputs.flatMap(input => input.content.flatMap(block => block.kind === 'text' ? [block.text] : [])).join('\n').trim()
  }
  const parts: string[] = []
  if (includeBrief) parts.push(`[dsh-superagent Ticket ${spec.brief.title}]`)
  if (includeBrief || turn.contextUpdate) {
    const { prompt, skills } = turn.contextUpdate ?? spec.brief
    if (turn.contextUpdate) parts.push(`[Prompt update revision ${prompt.revision}]`)
    for (const block of prompt.content) {
      if (block.kind === 'text' && block.text) parts.push(block.text)
    }
    // An update replaces the full skill set, including the case where all skills were removed.
    if (turn.contextUpdate) parts.push('This revision replaces the previous worker prompt and all previous skill instructions.')
    if (skills.length) {
      parts.push('## Skills')
      for (const skill of skills) {
        parts.push(`### ${skill.name}\n${skill.content.map(c => c.kind === 'text' ? c.text : '').join('\n')}`)
      }
    }
  }
  if (includeBrief) {
    if (spec.brief.assignment) parts.push(`## Assignment\n${spec.brief.assignment}`)
    if (spec.brief.acceptanceCriteria.length) {
      parts.push(`## Acceptance Criteria\n${spec.brief.acceptanceCriteria.map(c => `- ${c}`).join('\n')}`)
    }
    const tools = spec.target.placement === 'remote'
      ? 'Use your native shell and tools inside the current execution-node worktree for Git, tests and previews. Use native `git push` for the frozen ticket branch. Use only the advertised `dsh_worker` MCP tools for Ticket coordination and repository delivery: `repo_pr_inspect`, `repo_pr_create_or_adopt`, `repo_pr_update`, `repo_pr_comment`, `repo_review_reply`, and `repo_review_thread_resolve` (when supported). After creating or adopting a PR, report `orchestrator_report` with `state: progress` and `pr_number`; after acceptance, report `state: ready` with `pr_number` and the full current `commit_sha`. Do not invoke `gh` or `gitea-api` on a remote node.'
      : 'Use `dsh_worker` MCP tools (`orchestrator_read`, `orchestrator_ack`, `orchestrator_report`, `repo_pr_inspect`, `repo_pr_create_or_adopt`, `repo_pr_update`, `repo_pr_comment`, `repo_review_reply`, `repo_review_thread_resolve`, `skill_env`, `run_skill_command`, etc.) for Ticket coordination and repository delivery. Existing local provider shims remain available for compatibility, but new PR and review writes should use the repository tools. After creating or adopting a PR, report `orchestrator_report` with `state: progress` and `pr_number`; after acceptance, report `state: ready` with `pr_number` and the full current `commit_sha`.'
    parts.push(`## Sandbox & Tools Note\n${tools} Never inspect host state/credential directories directly. Do not leave background servers or processes running (such as \`vite\`, \`mvn spring-boot:run\`, \`node\`, or \`java\`): always stop any temporary test or screenshot servers before finishing.`)
  }
  // A native resume may outlive the original prompt. Repeat the frozen mandate on every turn.
  if (ticketId) parts.push(`For multiple outcomes, criteria or resumed work read ticket/${ticketId}/coverage. Preserve its keys and include coverage and coverage_revision on ready.`)
  const mandate = spec.brief.mandate
  if (mandate) {
    parts.push(`## Mandate\n${JSON.stringify({ strength: mandate.strength, scope: mandate.scope, policyVersion: mandate.policyVersion })}`)
    const limits = mandateInstructions(mandate)
    if (limits) parts.push(limits)
  }
  if (turn.inputs.length) {
    parts.push('## Inputs')
    for (const input of turn.inputs) {
      const text = input.content.map(c => c.kind === 'text' ? c.text : c.kind === 'resource' ? `[resource:${c.uri}]` : `[${c.kind}:${c.path}]`).join('\n')
      parts.push(`[${input.source} #${input.ticketSeq} (${input.id})]\n${text}`)
    }
  }
  if (!includeBrief && !turn.contextUpdate && !turn.inputs.length) {
    parts.push(`Continue working on ticket "${spec.brief.title}" from the current workspace, git history, and thread state. Report progress or completion with \`orchestrator_report\`.`)
  }
  return parts.join('\n\n').trim()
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
