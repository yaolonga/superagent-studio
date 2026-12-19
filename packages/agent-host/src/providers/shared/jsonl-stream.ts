/**
 * Shared streaming UTF-8 JSONL decoder base for headless external agent CLI output.
 * Safely handles split multi-byte UTF-8 chunks, CRLF/LF newlines, oversized lines, and malformed JSON.
 */
import { StringDecoder } from 'node:string_decoder'
import type { ExecutionError } from '@superagent-studio/contracts/hosted'

export function clampTextOutput(raw: string | undefined, maxChars = 8000): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}\n…(truncated)` : trimmed
}

export function formatJsonOutput(value: unknown, maxChars = 8000): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return clampTextOutput(value, maxChars)
  try {
    return clampTextOutput(JSON.stringify(value, null, 2), maxChars)
  } catch {
    return undefined
  }
}

/** Buffered UTF-8 JSONL splitter invoking `onRecord` per parsed object line or emitting structured warnings. */
export class JsonlStreamParser<Event> {
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''
  private droppingOversized = false

  constructor(
    private readonly onRecord: (obj: Record<string, unknown>) => Event[],
    private readonly onWarning: (error: ExecutionError) => Event,
    private readonly maxLineBytes = 512 * 1024,
  ) {}

  push(chunk: Buffer): Event[] {
    const out: Event[] = []
    this.consume(this.decoder.write(chunk), out)
    return out
  }

  flush(): Event[] {
    const out: Event[] = []
    this.consume(this.decoder.end(), out)
    if (this.droppingOversized) {
      this.droppingOversized = false
    } else if (this.buffer.trim()) {
      out.push(...this.parseLine(this.buffer.trim()))
    }
    this.buffer = ''
    return out
  }

  private consume(text: string, out: Event[]): void {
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
          out.push(this.onWarning({
            code: 'OVERSIZED_JSONL_LINE',
            message: `Dropped JSONL line exceeding ${this.maxLineBytes} bytes`,
            phase: 'observe',
            retryable: false,
          }))
          continue
        }
        const full = combined.trim()
        if (full) out.push(...this.parseLine(full))
      }
    }
    const tail = text.slice(start)
    if (!tail || this.droppingOversized) return
    if (Buffer.byteLength(this.buffer + tail, 'utf8') > this.maxLineBytes) {
      this.buffer = ''
      this.droppingOversized = true
      out.push(this.onWarning({
        code: 'OVERSIZED_JSONL_LINE',
        message: `Dropped JSONL line exceeding ${this.maxLineBytes} bytes`,
        phase: 'observe',
        retryable: false,
      }))
      return
    }
    this.buffer += tail
  }

  private parseLine(line: string): Event[] {
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      return [this.onWarning({
        code: 'MALFORMED_JSONL',
        message: `Unparseable JSONL line: ${line.slice(0, 160)}`,
        phase: 'observe',
        retryable: false,
      })]
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
    return this.onRecord(raw as Record<string, unknown>)
  }
}
