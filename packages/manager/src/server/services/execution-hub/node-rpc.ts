import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'

export class HubNodeRpcError extends Error {
  constructor(readonly code: 'offline' | 'confirmationPending' | 'invalidReply', message: string) { super(message) }
}

/** Owns correlation and timeouts for one registered socket, independently of its execution channels. */
export class HubNodeRpc {
  private readonly pending = new Map<string, (error?: Error, result?: unknown) => void>()
  private readonly notificationListeners = new Map<string, Set<(params: unknown) => void>>()
  private readonly closeListeners = new Set<(reason: string) => void>()
  private closed = false

  constructor(private readonly socket: WebSocket) {}

  request(method: string, params: object, options: { timeoutMs?: number; signal?: AbortSignal; cancelOnTimeout?: boolean } = {}): Promise<unknown> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) throw new HubNodeRpcError('offline', '执行器节点当前未连接 Hub')
    if (this.pending.size >= 32) throw new HubNodeRpcError('offline', '节点管理通道繁忙，请稍后重试')
    const { signal } = options
    signal?.throwIfAborted()
    const id = `hub-${randomUUID()}`
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, result?: unknown) => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve(result)
      }
      const notifyCancellation = () => {
        if (this.socket.readyState !== WebSocket.OPEN) return
        try { this.socket.send(JSON.stringify({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } })) }
        catch { /* Closing the registration socket also cancels the node request. */ }
      }
      const abort = () => {
        notifyCancellation()
        finish(new HubNodeRpcError('confirmationPending', '已取消等待节点响应'))
      }
      const timer = setTimeout(() => {
        if (options.cancelOnTimeout) notifyCancellation()
        finish(new HubNodeRpcError('confirmationPending', '等待节点确认超时'))
      }, options.timeoutMs ?? 10_000)
      this.pending.set(id, finish)
      signal?.addEventListener('abort', abort, { once: true })
      try {
        this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }), error => {
          if (error) finish(new HubNodeRpcError('confirmationPending', '节点连接未确认收到请求'))
        })
      } catch { finish(new HubNodeRpcError('confirmationPending', '节点连接未确认收到请求')) }
    })
  }

  notify(method: string, params: object): void {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) throw new HubNodeRpcError('offline', '执行器节点当前未连接 Hub')
    const message = JSON.stringify({ jsonrpc: '2.0', method, params })
    if (Buffer.byteLength(message) > 12 * 1024 || this.socket.bufferedAmount > 1024 * 1024) {
      throw new HubNodeRpcError('offline', '节点管理通道繁忙，请稍后重试')
    }
    this.socket.send(message, error => { if (error) this.close('执行器节点通知发送失败') })
  }

  onNotification(method: string, listener: (params: unknown) => void): () => void {
    const listeners = this.notificationListeners.get(method) ?? new Set()
    listeners.add(listener)
    this.notificationListeners.set(method, listeners)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.notificationListeners.delete(method)
    }
  }

  onClose(listener: (reason: string) => void): () => void {
    if (this.closed) { listener('执行器节点已断开连接'); return () => {} }
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  receive(message: Record<string, unknown>, size: number): void {
    if (message.jsonrpc !== '2.0') return
    if (message.id === undefined && typeof message.method === 'string') {
      if (size > 64 * 1024) return
      const listeners = this.notificationListeners.get(message.method)
      if (listeners) for (const listener of listeners) {
        try { listener(message.params) } catch { /* Notifications cannot fail the registration channel. */ }
      }
      return
    }
    if (typeof message.id !== 'string' || message.method !== undefined) return
    const finish = this.pending.get(message.id)
    if (!finish) return
    if (size > 64 * 1024 || !Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')) {
      finish(new HubNodeRpcError('invalidReply', '节点返回了无效的管理响应'))
    } else finish(undefined, message.result)
  }

  close(reason: string): void {
    if (this.closed) return
    this.closed = true
    for (const finish of this.pending.values()) finish(new HubNodeRpcError('confirmationPending', reason))
    this.notificationListeners.clear()
    for (const listener of this.closeListeners) {
      try { listener(reason) } catch { /* Close observers are independent. */ }
    }
    this.closeListeners.clear()
  }
}
