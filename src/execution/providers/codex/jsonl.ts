/**
 * Streaming JSONL decoder and Codex `exec --json` event normalizer.
 * Handles split UTF-8 chunks, CRLF/LF newlines, oversized lines, malformed JSON, and unknown event types safely.
 */
import { StringDecoder } from 'node:string_decoder'
import type { ExecutionError, JsonValue } from '../../contracts/hosted.ts'

export type NormalizedCodexEvent =
  | { kind: 'thread'; threadId: string; nativeEventId?: string }
  | { kind: 'turn.started'; nativeTurnId?: string }
  | { kind: 'turn.completed'; usage?: JsonValue }
  | { kind: 'turn.failed'; message: string; code?: string }
  | { kind: 'assistant.text'; text: string; nativeKind?: string }
  | { kind: 'progress'; text: string; nativeKind?: string }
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
      const completed = type === 'item.completed'
      if (completed && (itemType === 'agent_message' || itemType === 'message')) {
        const text = typeof item.text === 'string' ? item.text
          : Array.isArray(item.content) ? item.content.map(c => (c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string') ? (c as Record<string, unknown>).text as string : '').join('\n')
          : ''
        if (text.trim()) return [{ kind: 'assistant.text', text: text.trim(), nativeKind: itemType }]
      }
      if (completed && itemType === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
        return [{ kind: 'progress', text: item.text.trim(), nativeKind: 'reasoning' }]
      }
      if (itemType === 'command_execution') {
        const rawCmd = Array.isArray(item.command) ? item.command.map(String).join(' ') : typeof item.command === 'string' ? item.command : ''
        const cmd = rawCmd.replace(/\s+/g, ' ').trim().slice(0, 240)
        if (!cmd) return []
        if (!completed) return [{ kind: 'progress', text: `Running command: ${cmd}`, nativeKind: 'command_execution' }]
        const status = typeof item.status === 'string' ? item.status : 'completed'
        const exitCode = typeof item.exit_code === 'number' ? ` (exit ${item.exit_code})` : ''
        return [{ kind: 'progress', text: `Command ${status}${exitCode}: ${cmd}`, nativeKind: 'command_execution' }]
      }
      if (itemType === 'mcp_tool_call') {
        const server = typeof item.server === 'string' ? item.server : 'mcp'
        const tool = typeof item.tool === 'string' ? item.tool : 'tool'
        if (!completed) return [{ kind: 'progress', text: `Calling MCP ${server}.${tool}`, nativeKind: 'mcp_tool_call' }]
        const status = typeof item.status === 'string' ? item.status : 'completed'
        const errMsg = item.error && typeof item.error === 'object' && typeof (item.error as Record<string, unknown>).message === 'string'
          ? `: ${(item.error as Record<string, unknown>).message as string}`
          : ''
        return [{ kind: 'progress', text: `MCP ${server}.${tool} ${status}${errMsg}`, nativeKind: 'mcp_tool_call' }]
      }
      if (completed && itemType === 'file_change' && Array.isArray(item.changes)) {
        const files = item.changes
          .flatMap(c => c && typeof c === 'object' && typeof (c as Record<string, unknown>).path === 'string'
            ? [`${typeof (c as Record<string, unknown>).kind === 'string' ? (c as Record<string, unknown>).kind as string : 'edit'} ${(c as Record<string, unknown>).path as string}`]
            : [])
          .slice(0, 8)
        if (files.length) return [{ kind: 'progress', text: `Files changed: ${files.join(', ')}`, nativeKind: 'file_change' }]
      }
      if (completed && itemType === 'web_search' && typeof item.query === 'string' && item.query.trim()) {
        return [{ kind: 'progress', text: `Web search: ${item.query.trim().slice(0, 200)}`, nativeKind: 'web_search' }]
      }
    }
    return []
  }
}
