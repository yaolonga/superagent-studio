import { describe, expect, it } from 'vitest'
import { getGiteaPull } from '../src/sources/repo/gitea/client.ts'

describe('Gitea request cancellation', () => {
  it('passes the caller signal and rejects promptly when it aborts', async () => {
    const controller = new AbortController()
    let seen: AbortSignal | undefined
    const fetchImpl: typeof fetch = async (_input, init) => {
      seen = init?.signal as AbortSignal | undefined
      await new Promise<void>((_, reject) => {
        const signal = init?.signal
        if (signal?.aborted) reject(signal.reason)
        else signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      throw new Error('unreachable')
    }
    const pending = getGiteaPull('https://git.example.com', 'token', 'team/demo', 12, fetchImpl, controller.signal)
    await Promise.resolve()
    controller.abort()
    await expect(pending).rejects.toBeDefined()
    expect(seen).toBeDefined()
  })
})
