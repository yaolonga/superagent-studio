/** `work`, or false once `signal` aborts or `ms` pass first. The losing timer and listener never outlive the wait. */
export function until<T>(work: Promise<T>, signal?: AbortSignal, ms?: number): Promise<T | false> {
  if (signal?.aborted) {
    // The supplied work is already in flight. Observe its rejection just as Promise.race does below.
    void work.catch(() => {})
    return Promise.resolve(false)
  }
  let stop!: () => void
  const stopped = new Promise<false>(resolve => { stop = () => { resolve(false) } })
  signal?.addEventListener('abort', stop, { once: true })
  const timer = ms === undefined ? undefined : setTimeout(stop, ms)
  timer?.unref?.()
  return Promise.race([work, stopped]).finally(() => { signal?.removeEventListener('abort', stop); clearTimeout(timer) })
}
