/** ACP v1 uses newline-delimited UTF-8 JSON-RPC in both directions over stdio. */
import { StringDecoder } from 'node:string_decoder'
import type { ManagedProcess } from '../../agent-host/process-tree.ts'
import { transient } from '../../application/transient-error.ts'

type Params = Record<string, unknown>
export const isRecord = (value: unknown): value is Params => !!value && typeof value === 'object' && !Array.isArray(value)
const MAX_FRAME = 4 * 1024 * 1024

/** Sanitized transport failure with provider code and explicit retry classification. */
export class AcpFailure extends Error {
  constructor(message: string, readonly providerCode: string, readonly retryable = false) { super(message) }
}

interface Pending {
  id: number
  method: string
  resolve(value: unknown): void
  reject(error: Error): void
}

interface Client {
  bridgeToken(): string | undefined
  update(params: Params): Promise<void>
  permission(params: Params): Promise<unknown>
}

/** One client request at a time. Agent requests and notifications may arrive before its reply. */
export class AcpTransport {
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''
  private pending?: Pending
  private nextId = 1
  private failure?: Error
  private reading = Promise.resolve()

  constructor(private readonly worker: ManagedProcess, private readonly client: Client) {
    const { stdin, stdout } = worker.child
    stdin?.on('error', () => this.close(new AcpFailure('ACP stdin closed.', 'EPIPE', true)))
    stdout?.on('error', () => this.close(new AcpFailure('ACP stdout closed.', 'EPIPE', true)))
    stdout?.on('data', (chunk: Buffer) => {
      // Bound buffered events and deliver progress before the corresponding prompt reply.
      stdout.pause()
      this.reading = this.consume(chunk).catch(() => this.close(new AcpFailure('Invalid ACP frame or event.', 'PROTOCOL_ERROR')))
        .finally(() => stdout.resume())
    })
    void worker.exited.then(async exit => {
      await this.reading
      this.close(exit.spawnError ? new AcpFailure('Could not start ACP CLI.', 'SPAWN_ERROR')
        : new AcpFailure(`ACP CLI closed unexpectedly (${exit.exitCode ?? exit.signal ?? 'unknown'}).`, 'PROCESS_EXIT'))
    })
  }

  request(method: string, params: Params): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    if (this.pending) return Promise.reject(new Error('An ACP request is already pending.'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending = { id, method, resolve, reject }
      this.send({ id, method, params })
    })
  }

  get prompting(): boolean { return this.pending?.method === 'session/prompt' }

  cancel(sessionId: string): void {
    if (this.prompting) this.send({ method: 'session/cancel', params: { sessionId } })
  }

  close(error: Error = new Error('ACP connection closed.')): void {
    if (this.failure) return
    this.failure = error
    this.pending?.reject(error)
    this.pending = undefined
    this.worker.child.stdin?.end()
  }

  private send(message: Params): void {
    if (this.failure) return
    const stdin = this.worker.child.stdin
    if (!stdin?.writable) return this.close(new AcpFailure('ACP stdin unavailable.', 'EPIPE', true))
    const frame = JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'
    if (stdin.writableLength + Buffer.byteLength(frame) > MAX_FRAME) {
      return this.close(new AcpFailure('ACP write exceeds 4 MiB.', 'FRAME_LIMIT'))
    }
    // A false return indicates backpressure. The write is still queued.
    stdin.write(frame)
  }

  private async consume(chunk: Buffer): Promise<void> {
    this.buffer += this.decoder.write(chunk)
    while (!this.failure) {
      const end = this.buffer.indexOf('\n')
      const line = end < 0 ? this.buffer : this.buffer.slice(0, end)
      if (Buffer.byteLength(line) > MAX_FRAME) return this.close(new AcpFailure('ACP frame exceeds 4 MiB.', 'FRAME_LIMIT'))
      if (end < 0) return
      this.buffer = this.buffer.slice(end + 1)
      if (!line.trim()) continue
      const token = this.client.bridgeToken()
      const message: unknown = JSON.parse(token ? line.replaceAll(token, '[redacted]') : line)
      if (!isRecord(message) || message.jsonrpc !== '2.0') throw new Error('Malformed JSON-RPC message.')
      const { id, method, params = {} } = message
      if (method === undefined) {
        const pending = this.pending
        if (!pending || id !== pending.id) continue // Late, duplicate or unrelated response.
        this.pending = undefined
        if (isRecord(message.error) && typeof message.error.code === 'number') {
          const code = message.error.code
          const reason = code === -32000 ? 'Authentication required' : code === -32002 ? 'Session not found' : 'Request failed'
          // Agent messages/data may contain credentials or echo the entire session setup.
          pending.reject(new AcpFailure(`ACP ${pending.method} ${reason} (${code}).`, String(code),
            code !== -32000 && code !== -32002 && transient(message.error)))
        } else if ('result' in message && !('error' in message)) pending.resolve(message.result)
        else pending.reject(new AcpFailure('Invalid ACP response.', 'PROTOCOL_ERROR'))
        continue
      }
      if (typeof method !== 'string' || !isRecord(params)) throw new Error('Malformed ACP method.')
      if (id === undefined) {
        if (method === 'session/update' && this.prompting) await this.client.update(params)
      } else if (typeof id === 'string' || Number.isSafeInteger(id)) {
        if (method === 'session/request_permission') this.send({ id, result: await this.client.permission(params) })
        else this.send({ id, error: { code: -32601, message: 'Method not found' } })
      } else throw new Error('Invalid ACP request id.')
    }
  }
}
