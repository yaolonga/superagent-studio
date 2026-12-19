/**
 * Streaming JSONL decoder and Codex `exec --json` event normalizer.
 * Handles split UTF-8 chunks, CRLF/LF newlines, oversized lines, malformed JSON, and unknown event types safely.
 */
import { StringDecoder } from 'node:string_decoder'
import type { ExecutionError, JsonValue } from '@superagent-studio/contracts/hosted'
import type { TranscriptToolMeta } from '@superagent-studio/contracts'

const MAX_TOOL_OUTPUT_CHARS = 8000

const clampOutput = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.length > MAX_TOOL_OUTPUT_CHARS ? `${trimmed.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n…(truncated)` : trimmed
}

const formatJsonText = (value: unknown): string | undefined => {
  if (value === undefined) return undefined
  if (typeof value === 'string') return clampOutput(value)
  try {
    return clampOutput(JSON.stringify(value, null, 2))
  } catch {
    return undefined
  }
}

export type NormalizedCodexEvent =
  | { kind: 'thread'; threadId: string; nativeEventId?: string }
  | { kind: 'turn.started'; nativeTurnId?: string }
  | { kind: 'turn.completed'; usage?: JsonValue }
  | { kind: 'turn.failed'; message: string; code?: string }
  | { kind: 'assistant.text'; text: string; nativeKind?: string }
  | { kind: 'progress'; text: string; nativeKind?: string; itemId?: string; tool?: TranscriptToolMeta }
  | { kind: 'warning'; error: ExecutionError }

/** Stateful streaming JSONL decoder normalizing Codex CLI stdout chunks into typed execution events. */
export class CodexJsonlDecoder {
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''
  private droppingOversized = false

  constructor(private readonly maxLineBytes = 512 * 1024) {}

  push(chunk: Buffer): NormalizedCodexEvent[] {
    const out: NormalizedCodexEvent[] = []
    const text = this.decoder.write(chunk)
    this.consume(text, out)
    return out
  }

  flush(): NormalizedCodexEvent[] {
    const out: NormalizedCodexEvent[] = []
    const rest = this.decoder.end()
    this.consume(rest, out)
    if (this.droppingOversized) {
      this.droppingOversized = false
    } else if (this.buffer.trim()) {
      out.push(...this.parseLine(this.buffer.trim()))
    }
    this.buffer = ''
    return out
  }

  private consume(text: string, out: NormalizedCodexEvent[]): void {
    if (!text) return
    let start = 0
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10 /* \n */) {
        const segment = text.slice(start, i).replace(/\r$/, '')
        start = i + 1
        if (this.droppingOversized) {
          this.droppingOversized = false
          this.buffer = ''
          continue
        }
        const combined = this.buffer + segment
        this.buffer = ''
        if (Buffer.byteLength(combined, 'utf8') > this.maxLineBytes) {
          out.push({
            kind: 'warning',
            error: { code: 'OVERSIZED_JSONL_LINE', message: `Dropped JSONL line exceeding ${this.maxLineBytes} bytes`, phase: 'observe', retryable: false },
          })
          continue
        }
        const full = combined.trim()
        if (full) out.push(...this.parseLine(full))
      }
    }
    const tail = text.slice(start)
    if (!tail) return
    if (this.droppingOversized) return
    if (Buffer.byteLength(this.buffer + tail, 'utf8') > this.maxLineBytes) {
      this.buffer = ''
      this.droppingOversized = true
      out.push({
        kind: 'warning',
        error: { code: 'OVERSIZED_JSONL_LINE', message: `Dropped JSONL line exceeding ${this.maxLineBytes} bytes`, phase: 'observe', retryable: false },
      })
      return
    }
    this.buffer += tail
  }

  private parseLine(line: string): NormalizedCodexEvent[] {
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      return [{
        kind: 'warning',
        error: { code: 'MALFORMED_JSONL', message: `Unparseable JSONL line: ${line.slice(0, 160)}`, phase: 'observe', retryable: false },
      }]
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
    const obj = raw as Record<string, unknown>
    const type = typeof obj.type === 'string' ? obj.type : ''

    if (type === 'thread.started' && typeof obj.thread_id === 'string' && obj.thread_id) {
      return [{ kind: 'thread', threadId: obj.thread_id }]
    }
    if (type === 'session_configured' && typeof obj.session_id === 'string' && obj.session_id) {
      return [{ kind: 'thread', threadId: obj.session_id }]
    }
    if (type === 'turn.started') {
      return [{ kind: 'turn.started', ...(typeof obj.turn_id === 'string' ? { nativeTurnId: obj.turn_id } : {}) }]
    }
    if (type === 'turn.completed') {
      return [{ kind: 'turn.completed', ...(obj.usage !== undefined ? { usage: obj.usage as JsonValue } : {}) }]
    }
    if (type === 'turn.failed' || type === 'error') {
      const errObj = obj.error && typeof obj.error === 'object' ? obj.error as Record<string, unknown> : obj
      const msg = typeof errObj.message === 'string' ? errObj.message : typeof obj.message === 'string' ? obj.message : 'Codex turn failed'
      return [{ kind: 'turn.failed', message: msg, ...(typeof errObj.code === 'string' ? { code: errObj.code } : {}) }]
    }
    if ((type === 'item.started' || type === 'item.completed') && obj.item && typeof obj.item === 'object') {
      const item = obj.item as Record<string, unknown>
      const itemType = typeof item.type === 'string' ? item.type : ''
      const itemId = typeof item.id === 'string' && item.id ? item.id : undefined
      const completed = type === 'item.completed'
      if (completed && (itemType === 'agent_message' || itemType === 'message')) {
        const text = typeof item.text === 'string' ? item.text
          : Array.isArray(item.content) ? item.content.map(c => (c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string') ? (c as Record<string, unknown>).text as string : '').join('\n')
          : ''
        if (text.trim()) return [{ kind: 'assistant.text', text: text.trim(), nativeKind: itemType }]
      }
      if (completed && itemType === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
        return [{ kind: 'progress', text: item.text.trim(), nativeKind: 'reasoning', ...(itemId ? { itemId } : {}) }]
      }
      if (itemType === 'command_execution') {
        const rawCmd = Array.isArray(item.command) ? item.command.map(String).join(' ') : typeof item.command === 'string' ? item.command : ''
        const fullCmd = rawCmd.replace(/\s+/g, ' ').trim()
        const cmd = fullCmd.slice(0, 240)
        if (!cmd) return []
        if (!completed) {
          return [{
            kind: 'progress',
            text: `Running command: ${cmd}`,
            nativeKind: 'command_execution',
            ...(itemId ? { itemId } : {}),
            tool: { ...(itemId ? { callId: itemId } : {}), category: 'command', name: 'Shell', summary: cmd, detail: fullCmd, status: 'running' },
          }]
        }
        const statusText = typeof item.status === 'string' ? item.status : 'completed'
        const exitNum = typeof item.exit_code === 'number' ? item.exit_code : undefined
        const exitCode = exitNum !== undefined ? ` (exit ${exitNum})` : ''
        const failed = statusText === 'failed' || statusText === 'error' || (exitNum !== undefined && exitNum !== 0)
        const output = clampOutput(typeof item.aggregated_output === 'string' ? item.aggregated_output : undefined)
        return [{
          kind: 'progress',
          text: `Command ${statusText}${exitCode}: ${cmd}`,
          nativeKind: 'command_execution',
          ...(itemId ? { itemId } : {}),
          tool: {
            ...(itemId ? { callId: itemId } : {}),
            category: 'command',
            name: 'Shell',
            summary: cmd,
            detail: fullCmd,
            ...(output ? { output } : {}),
            status: failed ? 'error' : 'done',
            ...(exitNum !== undefined ? { exitCode: exitNum } : {}),
          },
        }]
      }
      if (itemType === 'mcp_tool_call') {
        const server = typeof item.server === 'string' ? item.server : 'mcp'
        const toolName = typeof item.tool === 'string' ? item.tool : 'tool'
        const qualified = `${server}.${toolName}`
        const detail = formatJsonText(item.arguments)
        if (!completed) {
          return [{
            kind: 'progress',
            text: `Calling MCP ${qualified}`,
            nativeKind: 'mcp_tool_call',
            ...(itemId ? { itemId } : {}),
            tool: { ...(itemId ? { callId: itemId } : {}), category: 'mcp', name: qualified, summary: qualified, ...(detail ? { detail } : {}), status: 'running' },
          }]
        }
        const statusText = typeof item.status === 'string' ? item.status : 'completed'
        const errText = item.error && typeof item.error === 'object' && typeof (item.error as Record<string, unknown>).message === 'string'
          ? (item.error as Record<string, unknown>).message as string
          : undefined
        const errMsg = errText ? `: ${errText}` : ''
        const failed = statusText === 'failed' || statusText === 'error' || Boolean(errText)
        const output = errText ?? formatJsonText(item.result)
        return [{
          kind: 'progress',
          text: `MCP ${qualified} ${statusText}${errMsg}`,
          nativeKind: 'mcp_tool_call',
          ...(itemId ? { itemId } : {}),
          tool: {
            ...(itemId ? { callId: itemId } : {}),
            category: 'mcp',
            name: qualified,
            summary: qualified,
            ...(detail ? { detail } : {}),
            ...(output ? { output } : {}),
            status: failed ? 'error' : 'done',
          },
        }]
      }
      if (completed && itemType === 'file_change' && Array.isArray(item.changes)) {
        const allFiles = item.changes
          .flatMap(c => c && typeof c === 'object' && typeof (c as Record<string, unknown>).path === 'string'
            ? [`${typeof (c as Record<string, unknown>).kind === 'string' ? (c as Record<string, unknown>).kind as string : 'edit'} ${(c as Record<string, unknown>).path as string}`]
            : [])
        const files = allFiles.slice(0, 8)
        if (files.length) {
          return [{
            kind: 'progress',
            text: `Files changed: ${files.join(', ')}`,
            nativeKind: 'file_change',
            ...(itemId ? { itemId } : {}),
            tool: {
              ...(itemId ? { callId: itemId } : {}),
              category: 'file',
              name: 'Files',
              summary: files.join(', '),
              ...(allFiles.length > 0 ? { detail: allFiles.join('\n') } : {}),
              status: 'done',
            },
          }]
        }
      }
      if (completed && itemType === 'web_search' && typeof item.query === 'string' && item.query.trim()) {
        const query = item.query.trim()
        return [{
          kind: 'progress',
          text: `Web search: ${query.slice(0, 200)}`,
          nativeKind: 'web_search',
          ...(itemId ? { itemId } : {}),
          tool: {
            ...(itemId ? { callId: itemId } : {}),
            category: 'search',
            name: 'Web Search',
            summary: query.slice(0, 200),
            detail: query,
            status: 'done',
          },
        }]
      }
    }
    return []
  }
}
