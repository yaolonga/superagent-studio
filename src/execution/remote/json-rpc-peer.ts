/**
 * Bidirectional JSON-RPC 2.0 peer over any `RemoteTransport`, plus an in-memory loopback
 * transport pair for deterministic protocol and serialization testing.
 */
import { randomUUID } from 'node:crypto'
import type { ExecutionError } from '../contracts/hosted.ts'
import {
  REMOTE_ERROR_CODES,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcMessage,
  type RemoteTransport,
} from '../contracts/remote-protocol.ts'

/** Error raised by `JsonRpcPeer.request()` when the remote side returns a JSON-RPC error or transport fails. */
export class JsonRpcRemoteError extends Error {
  readonly rpcCode: number
  readonly executionError?: ExecutionError

  constructor(error: JsonRpcErrorObject) {
    super(error.message)
    this.name = 'JsonRpcRemoteError'
    this.rpcCode = error.code
    this.executionError = error.data
  }
}

function toJsonRpcError(error: unknown): JsonRpcErrorObject {
  if (error instanceof JsonRpcRemoteError) {
    return {
      code: error.rpcCode,
      message: error.message,
      ...(error.executionError ? { data: error.executionError } : {}),
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return {
    code: REMOTE_ERROR_CODES.INTERNAL_ERROR,
    message,
    data: {
      code: 'INTERNAL_ERROR',
      message,
      phase: 'observe',
      retryable: false,
    },
  }
}

/**
 * Bidirectional JSON-RPC 2.0 peer supporting concurrent outbound requests, inbound request handlers,
 * one-way notifications, per-request timeouts, and clean teardown on transport close.
 */
export class JsonRpcPeer {
  private readonly pending = new Map<JsonRpcId, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer?: ReturnType<typeof setTimeout>
  }>()
  private readonly requestHandlers = new Map<string, (params: unknown) => Promise<unknown> | unknown>()
  private readonly notificationHandlers = new Map<string, (params: unknown) => void>()
  private readonly unsubs: Array<() => void> = []
  private closed = false

  constructor(private readonly transport: RemoteTransport, private readonly defaultTimeoutMs = 30_000) {
    this.unsubs.push(transport.onMessage(msg => { void this.dispatchIncoming(msg) }))
    this.unsubs.push(transport.onClose(() => this.handleClose()))
  }

  onRequest<TParams, TResult>(method: string, handler: (params: TParams) => Promise<TResult> | TResult): void {
    this.requestHandlers.set(method, handler as (params: unknown) => Promise<unknown> | unknown)
  }

  onNotification<TParams>(method: string, handler: (params: TParams) => void): void {
    this.notificationHandlers.set(method, handler as (params: unknown) => void)
  }

  notify<TParams>(method: string, params: TParams): void {
    if (this.closed) return
    this.transport.send({ jsonrpc: '2.0', method, params })
  }

  request<TParams, TResult>(method: string, params: TParams, timeoutMs = this.defaultTimeoutMs): Promise<TResult> {
    if (this.closed) {
      return Promise.reject(new JsonRpcRemoteError({
        code: REMOTE_ERROR_CODES.NODE_UNAVAILABLE,
        message: 'Remote transport is closed',
        data: { code: 'NODE_UNAVAILABLE', message: 'Remote transport is closed', phase: 'observe', retryable: true },
      }))
    }
    const id = `rpc-${randomUUID().slice(0, 12)}`
    return new Promise<TResult>((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            if (!this.pending.delete(id)) return
            reject(new JsonRpcRemoteError({
              code: REMOTE_ERROR_CODES.REQUEST_TIMEOUT,
              message: `JSON-RPC request ${method} timed out after ${timeoutMs}ms`,
              data: {
                code: 'REQUEST_TIMEOUT',
                message: `JSON-RPC request ${method} timed out after ${timeoutMs}ms`,
                phase: 'observe',
                retryable: true,
              },
            }))
          }, timeoutMs)
        : undefined
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        ...(timer ? { timer } : {}),
      })
      try {
        this.transport.send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        if (timer) clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return
    this.handleClose()
    this.transport.close(code, reason)
  }

  private async dispatchIncoming(msg: JsonRpcMessage): Promise<void> {
    if (!('method' in msg)) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (entry.timer) clearTimeout(entry.timer)
      if ('error' in msg) entry.reject(new JsonRpcRemoteError(msg.error))
      else entry.resolve(msg.result)
      return
    }
    if (!('id' in msg) || msg.id === undefined) {
      const handler = this.notificationHandlers.get(msg.method)
      if (handler) {
        try { handler(msg.params) } catch { /* Notification handlers do not reply */ }
      }
      return
    }
    const handler = this.requestHandlers.get(msg.method)
    if (!handler) {
      this.transport.send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      })
      return
    }
    try {
      const result = await handler(msg.params)
      if (!this.closed) {
        this.transport.send({ jsonrpc: '2.0', id: msg.id, result })
      }
    } catch (error) {
      if (!this.closed) {
        this.transport.send({ jsonrpc: '2.0', id: msg.id, error: toJsonRpcError(error) })
      }
    }
  }

  private handleClose(): void {
    if (this.closed) return
    this.closed = true
    for (const unsub of this.unsubs) unsub()
    this.unsubs.length = 0
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(new JsonRpcRemoteError({
        code: REMOTE_ERROR_CODES.NODE_UNAVAILABLE,
        message: 'Remote transport closed before response arrived',
        data: {
          code: 'NODE_UNAVAILABLE',
          message: 'Remote transport closed before response arrived',
          phase: 'observe',
          retryable: true,
        },
      }))
    }
  }
}

/** Creates two connected in-memory `RemoteTransport` ends that round-trip frames through JSON serialization. */
export function createLoopbackTransportPair(): [RemoteTransport, RemoteTransport] {
  const listenersA = { msg: new Set<(m: JsonRpcMessage) => void>(), close: new Set<(c?: number, r?: string) => void>() }
  const listenersB = { msg: new Set<(m: JsonRpcMessage) => void>(), close: new Set<(c?: number, r?: string) => void>() }
  let closed = false

  const makeEnd = (
    selfListeners: typeof listenersA,
    peerListeners: typeof listenersB,
  ): RemoteTransport => ({
    send(message) {
      if (closed) throw new Error('Loopback transport is closed')
      const cloned = JSON.parse(JSON.stringify(message)) as JsonRpcMessage
      queueMicrotask(() => {
        if (closed) return
        for (const fn of peerListeners.msg) fn(cloned)
      })
    },
    onMessage(handler) {
      selfListeners.msg.add(handler)
      return () => { selfListeners.msg.delete(handler) }
    },
    onClose(handler) {
      selfListeners.close.add(handler)
      return () => { selfListeners.close.delete(handler) }
    },
    close(code, reason) {
      if (closed) return
      closed = true
      for (const fn of listenersA.close) fn(code, reason)
      for (const fn of listenersB.close) fn(code, reason)
    },
  })

  return [makeEnd(listenersA, listenersB), makeEnd(listenersB, listenersA)]
}
