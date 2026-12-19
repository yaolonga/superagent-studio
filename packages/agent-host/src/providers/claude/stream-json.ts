/**
 * Streaming JSONL decoder and normalizer for Anthropic Claude Code (`claude -p --output-format stream-json --verbose`).
 * Normalizes `system` init sessions, `assistant` thinking/text/tool_use blocks, `user` tool_result blocks, and `result` events.
 */
import type { ExecutionError, JsonValue } from '@superagent-studio/contracts/hosted'
import type { TranscriptToolMeta } from '@superagent-studio/contracts'
import { JsonlStreamParser, clampTextOutput, formatJsonOutput } from '../shared/jsonl-stream.ts'

export type NormalizedClaudeEvent =
  | { kind: 'thread'; threadId: string }
  | { kind: 'turn.started'; nativeTurnId?: string }
  | { kind: 'turn.completed'; usage?: JsonValue }
  | { kind: 'turn.failed'; message: string; code?: string }
  | { kind: 'assistant.text'; text: string; nativeKind?: string }
  | { kind: 'progress'; text: string; nativeKind?: string; itemId?: string; tool?: TranscriptToolMeta }
  | { kind: 'warning'; error: ExecutionError }

function mapClaudeToolUse(id: string | undefined, rawName: string, input: Record<string, unknown> | undefined): {
  text: string
  tool: TranscriptToolMeta
} {
  const lower = rawName.toLowerCase()
  const detail = formatJsonOutput(input, 4000)
  if (lower === 'bash' || lower === 'bashtool') {
    const command = typeof input?.command === 'string' ? input.command.trim() : ''
    const summary = command || rawName
    return {
      text: `Running command: ${summary}`,
      tool: {
        ...(id ? { callId: id } : {}),
        category: 'command',
        name: 'Bash',
        summary,
        ...(detail ? { detail } : {}),
        status: 'running',
      },
    }
  }
  if (lower.startsWith('mcp__')) {
    const cleanName = rawName.slice('mcp__'.length).replace(/__/g, '.')
    return {
      text: `Calling MCP ${cleanName}`,
      tool: {
        ...(id ? { callId: id } : {}),
        category: 'mcp',
        name: cleanName,
        summary: cleanName,
        ...(detail ? { detail } : {}),
        status: 'running',
      },
    }
  }
  if (['read', 'edit', 'write', 'multiedit', 'notebookedit'].includes(lower)) {
    const filePath = typeof input?.file_path === 'string' ? input.file_path
      : typeof input?.path === 'string' ? input.path
      : typeof input?.notebook_path === 'string' ? input.notebook_path
      : ''
    const summary = filePath || rawName
    return {
      text: `${rawName}: ${summary}`,
      tool: {
        ...(id ? { callId: id } : {}),
        category: 'file',
        name: rawName,
        summary,
        ...(detail ? { detail } : {}),
        status: 'running',
      },
    }
  }
  if (['grep', 'glob', 'websearch', 'webfetch'].includes(lower)) {
    const query = typeof input?.pattern === 'string' ? input.pattern
      : typeof input?.query === 'string' ? input.query
      : typeof input?.url === 'string' ? input.url
      : ''
    const summary = query || rawName
    return {
      text: `${rawName}: ${summary}`,
      tool: {
        ...(id ? { callId: id } : {}),
        category: 'search',
        name: rawName,
        summary,
        ...(detail ? { detail } : {}),
        status: 'running',
      },
    }
  }
  return {
    text: `Calling tool ${rawName}`,
    tool: {
      ...(id ? { callId: id } : {}),
      category: 'tool',
      name: rawName,
      summary: rawName,
      ...(detail ? { detail } : {}),
      status: 'running',
    },
  }
}

const stripZeroWidth = (text: string): string => text.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()

function extractToolResultOutput(content: unknown): string | undefined {
  if (typeof content === 'string') return clampTextOutput(content)
  if (Array.isArray(content)) {
    const text = content
      .map(part => (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string')
        ? String((part as Record<string, unknown>).text)
        : '')
      .filter(Boolean)
      .join('\n')
    return clampTextOutput(text)
  }
  return formatJsonOutput(content)
}

function parseClaudeRecord(obj: Record<string, unknown>): NormalizedClaudeEvent[] {
  const type = typeof obj.type === 'string' ? obj.type : ''
  const out: NormalizedClaudeEvent[] = []
  const sessionId = typeof obj.session_id === 'string' && obj.session_id.trim() ? obj.session_id.trim() : undefined

  if (type === 'system') {
    if (sessionId) out.push({ kind: 'thread', threadId: sessionId })
    if (obj.subtype === 'init') {
      out.push({ kind: 'turn.started', ...(typeof obj.uuid === 'string' ? { nativeTurnId: obj.uuid } : {}) })
    }
    return out
  }

  if (type === 'assistant') {
    if (sessionId) out.push({ kind: 'thread', threadId: sessionId })
    const message = obj.message && typeof obj.message === 'object' ? obj.message as Record<string, unknown> : undefined
    const blocks = Array.isArray(message?.content) ? message.content : Array.isArray(obj.content) ? obj.content : []
    for (const rawBlock of blocks) {
      if (!rawBlock || typeof rawBlock !== 'object') continue
      const block = rawBlock as Record<string, unknown>
      const blockType = typeof block.type === 'string' ? block.type : ''
      if (blockType === 'thinking' && typeof block.thinking === 'string') {
        const cleaned = stripZeroWidth(block.thinking)
        if (cleaned) out.push({ kind: 'progress', text: cleaned, nativeKind: 'thinking' })
      } else if (blockType === 'text' && typeof block.text === 'string') {
        const cleaned = stripZeroWidth(block.text)
        if (cleaned) out.push({ kind: 'assistant.text', text: cleaned, nativeKind: 'assistant' })
      } else if (blockType === 'tool_use' && typeof block.name === 'string') {
        const id = typeof block.id === 'string' && block.id ? block.id : undefined
        const input = block.input && typeof block.input === 'object' && !Array.isArray(block.input)
          ? block.input as Record<string, unknown>
          : undefined
        const mapped = mapClaudeToolUse(id, block.name, input)
        out.push({
          kind: 'progress',
          text: mapped.text,
          nativeKind: 'tool_use',
          ...(id ? { itemId: id } : {}),
          tool: mapped.tool,
        })
      }
    }
    return out
  }

  if (type === 'user') {
    const message = obj.message && typeof obj.message === 'object' ? obj.message as Record<string, unknown> : undefined
    const blocks = Array.isArray(message?.content) ? message.content : Array.isArray(obj.content) ? obj.content : []
    for (const rawBlock of blocks) {
      if (!rawBlock || typeof rawBlock !== 'object') continue
      const block = rawBlock as Record<string, unknown>
      if (block.type !== 'tool_result') continue
      const callId = typeof block.tool_use_id === 'string' && block.tool_use_id ? block.tool_use_id : undefined
      const failed = block.is_error === true
      const output = extractToolResultOutput(block.content)
      out.push({
        kind: 'progress',
        text: output ? `Tool ${failed ? 'failed' : 'completed'}: ${output.slice(0, 120)}` : `Tool ${failed ? 'failed' : 'completed'}`,
        nativeKind: 'tool_result',
        ...(callId ? { itemId: callId } : {}),
        tool: {
          ...(callId ? { callId } : {}),
          category: 'tool',
          name: 'Tool',
          summary: '',
          ...(output ? { output } : {}),
          status: failed ? 'error' : 'done',
        },
      })
    }
    return out
  }

  if (type === 'result') {
    if (sessionId) out.push({ kind: 'thread', threadId: sessionId })
    const failed = obj.is_error === true || (typeof obj.subtype === 'string' && obj.subtype.startsWith('error_'))
    if (failed) {
      const errs = Array.isArray(obj.errors) ? obj.errors.filter(e => typeof e === 'string').join('; ') : ''
      const message = typeof obj.result === 'string' && obj.result.trim()
        ? obj.result.trim()
        : errs || (typeof obj.subtype === 'string' ? obj.subtype : 'Claude turn failed')
      out.push({ kind: 'turn.failed', message })
      return out
    }
    if (typeof obj.result === 'string') {
      const cleanedResult = stripZeroWidth(obj.result)
      if (cleanedResult) out.push({ kind: 'assistant.text', text: cleanedResult, nativeKind: 'result' })
    }
    out.push({
      kind: 'turn.completed',
      ...(obj.usage !== undefined ? { usage: obj.usage as JsonValue } : {}),
    })
    return out
  }

  if (type === 'error') {
    const errObj = obj.error && typeof obj.error === 'object' ? obj.error as Record<string, unknown> : undefined
    const message = (typeof errObj?.message === 'string' && errObj.message)
      || (typeof obj.message === 'string' && obj.message)
      || 'Claude error'
    const code = typeof errObj?.type === 'string' ? errObj.type : typeof obj.code === 'string' ? obj.code : undefined
    out.push({ kind: 'turn.failed', message, ...(code ? { code } : {}) })
  }
  return out
}

/** Stateful streaming JSONL decoder converting Claude Code `--output-format stream-json` chunks into typed execution events. */
export class ClaudeStreamJsonDecoder {
  private readonly parser: JsonlStreamParser<NormalizedClaudeEvent>

  constructor(maxLineBytes = 512 * 1024) {
    this.parser = new JsonlStreamParser<NormalizedClaudeEvent>(
      parseClaudeRecord,
      error => ({ kind: 'warning', error }),
      maxLineBytes,
    )
  }

  push(chunk: Buffer): NormalizedClaudeEvent[] {
    return this.parser.push(chunk)
  }

  flush(): NormalizedClaudeEvent[] {
    return this.parser.flush()
  }
}
