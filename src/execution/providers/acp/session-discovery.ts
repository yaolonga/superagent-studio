import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { spawnProcessTree } from '../../agent-host/process-tree.ts'
import { withDefaultHomeEnv } from '../shared/discovery.ts'
import type { AcpCliProvider, AcpSessionMetadata } from './catalog.ts'
import { AcpFailure, AcpTransport, isRecord } from './transport.ts'

interface SessionMetadataProbeOptions {
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs?: number
}

export async function probeAcpSessionMetadata(provider: AcpCliProvider, binary: string,
  options: SessionMetadataProbeOptions): Promise<AcpSessionMetadata> {
  const strategy = provider.sessionMetadata
  if (!strategy) return {}
  options.signal?.throwIfAborted()
  const directory = mkdtempSync(join(tmpdir(), 'dsh-acp-discovery-'))
  let worker: ReturnType<typeof spawnProcessTree> | undefined
  let rpc: AcpTransport | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const abort = () => rpc?.close(new Error('ACP configuration probe cancelled.'))
  try {
    const callerEnv = options.env ?? process.env
    const configHomePath = provider.configHome && callerEnv[provider.configHome.from]?.trim()
    const configHomeEnv = provider.configHome && configHomePath && isAbsolute(configHomePath)
      ? { [provider.configHome.to]: configHomePath }
      : {}
    worker = spawnProcessTree({ command: binary, args: [...provider.args, ...(strategy.extraArgs ?? [])], cwd: directory,
      env: withDefaultHomeEnv({ ...scrubbedParentEnv(), ...options.env, ...provider.env, ...strategy.env, ...configHomeEnv }), keepStdinOpen: true })
    rpc = new AcpTransport(worker, { bridgeToken: () => undefined, update: async () => {},
      permission: async () => ({ outcome: { outcome: 'cancelled' } }) })
    timer = setTimeout(() => rpc?.close(new Error('ACP configuration probe timed out.')), options.timeoutMs ?? strategy.timeoutMs ?? 8000)
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
    const initialized = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: 'dsh-superagent-discovery', version: '1.0.0' } })
    if (!isRecord(initialized) || initialized.protocolVersion !== 1 || !isRecord(initialized.agentCapabilities)) return {}
    options.signal?.throwIfAborted()
    try {
      const session = await rpc.request('session/new', { cwd: directory, mcpServers: [] })
      return strategy.read(session)
    } catch (error) {
      if (error instanceof AcpFailure && error.providerCode === '-32000') {
        return { authentication: 'required' }
      }
      throw error
    }
  } finally {
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
    rpc?.close()
    await worker?.terminate(300).catch(() => 'unknown')
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }
}
