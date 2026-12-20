export interface DraftSnapshot<T> {
  value: T
  saved: T | null
  loaded: boolean
  loading: boolean
  error: string
  dirty: boolean
  changedOnServer: boolean
}

interface DraftResourceOptions<T> {
  /** 只比较可编辑字段，目录和脱敏标记等服务端元数据不属于草稿。 */
  compare?: (value: T) => unknown
  /** 有未保存内容时，只更新服务端元数据，保留本地可编辑字段。 */
  preserve?: (server: T, draft: T) => T
}

/** 分区草稿状态；读取失败不会变成空配置，迟到请求不会覆盖新状态。 */
export class DraftResource<T> {
  private current: DraftSnapshot<T>
  private readonly listeners = new Set<() => void>()
  private request = 0
  private disposed = false

  constructor(
    initial: T,
    private readonly read: () => Promise<T>,
    private readonly options: DraftResourceOptions<T> = {},
  ) {
    this.current = {
      value: initial, saved: null, loaded: false, loading: true, error: '', dirty: false,
      changedOnServer: false,
    }
  }

  getSnapshot = (): DraftSnapshot<T> => this.current
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  get canSave(): boolean {
    const state = this.current
    return state.loaded && !state.loading && !state.error && !state.changedOnServer
  }

  private same(left: T, right: T): boolean {
    const compare = this.options.compare ?? ((value: T) => value)
    return JSON.stringify(compare(left)) === JSON.stringify(compare(right))
  }

  private publish(next: DraftSnapshot<T>): void {
    if (this.disposed) return
    this.current = next
    for (const listener of this.listeners) listener()
  }

  edit(next: T | ((value: T) => T)): void {
    const value = typeof next === 'function' ? (next as (value: T) => T)(this.current.value) : next
    const dirty = this.current.saved !== null && !this.same(value, this.current.saved)
    this.publish({ ...this.current, value, dirty, changedOnServer: dirty && this.current.changedOnServer })
  }

  /** 保存响应成功后，以提交的快照为基准；保存期间的新输入仍作为草稿保留。 */
  markSaved(submitted: T): void {
    this.request += 1
    this.publish({
      ...this.current, saved: submitted, loaded: true, loading: false, error: '',
      dirty: !this.same(this.current.value, submitted), changedOnServer: false,
    })
  }

  async reload(discardDraft = false): Promise<boolean> {
    if (this.disposed) return false
    const request = ++this.request
    this.publish({ ...this.current, loading: true, error: '' })
    try {
      const server = await this.read()
      if (this.disposed || request !== this.request) return false
      const previous = this.current
      const preserve = previous.dirty && !discardDraft
      const value = preserve ? this.options.preserve?.(server, previous.value) ?? previous.value : server
      this.publish({
        value, saved: server, loaded: true, loading: false, error: '', dirty: !this.same(value, server),
        changedOnServer: preserve && (previous.changedOnServer
          || (previous.saved !== null && !this.same(previous.saved, server))),
      })
      return true
    } catch (error) {
      if (this.disposed || request !== this.request) return false
      this.publish({ ...this.current, loading: false, error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }

  dispose(): void {
    this.disposed = true
    this.cancelPending()
    this.listeners.clear()
  }

  /** React effect 清理时取消旧读取；同一实例可在 StrictMode 重新订阅。 */
  cancelPending(): void {
    this.request += 1
  }
}
