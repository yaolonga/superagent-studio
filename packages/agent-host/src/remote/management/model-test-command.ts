import { z } from 'zod'
import { AGENT_MODEL_TEST_VERSION, agentModelTestInput, modelTestFailure } from '@superagent-studio/contracts/agent-model-test'
import { modelTestProviders, runAgentModelTest } from './model-test.ts'

const invocation = z.strictObject({
  request: agentModelTestInput,
  binary: z.string().min(1).max(4096),
  executionDefaults: z.record(z.string().max(64), z.union([z.string().max(2048), z.number(), z.boolean()])).optional(),
  environment: z.record(z.string().regex(/^[A-Z_][A-Z_0-9]*$/i), z.string().max(16_384)).optional(),
})

/** Internal one-shot protocol: one JSON line in, EOF cancels, one JSON result out. */
export async function runAgentModelTestCommand(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === '--capabilities') {
    console.log(JSON.stringify({ version: AGENT_MODEL_TEST_VERSION, providers: modelTestProviders() }))
    return
  }
  if (args.length !== 0) throw new Error('Invalid model test arguments')

  const controller = new AbortController()
  const abort = () => controller.abort()
  process.once('SIGINT', abort)
  process.once('SIGTERM', abort)
  const stdin = process.stdin
  stdin.once('end', abort)
  stdin.once('error', abort)
  const handshakeTimeout = setTimeout(abort, 5000)
  try {
    const request = invocation.safeParse(await readRequestLine(controller.signal))
    if (!request.success) {
      console.log(JSON.stringify(modelTestFailure('', 'invalidRequest')))
      return
    }
    clearTimeout(handshakeTimeout)
    const { environment, ...input } = request.data
    // Manager sends its trusted runtime environment over stdin to keep it out of WSL's arguments.
    Object.assign(process.env, environment)
    const result = await runAgentModelTest(input.request, { ...input, nodeId: 'self' }, controller.signal)
    console.log(JSON.stringify(result))
  } finally {
    clearTimeout(handshakeTimeout)
    process.off('SIGINT', abort)
    process.off('SIGTERM', abort)
    stdin.off('end', abort)
    stdin.destroy()
  }
}

function readRequestLine(signal: AbortSignal): Promise<unknown> {
  const stdin = process.stdin
  return new Promise(resolve => {
    let size = 0
    const chunks: Buffer[] = []
    const finish = (value?: unknown) => {
      stdin.off('data', data)
      signal.removeEventListener('abort', abort)
      resolve(value)
    }
    const abort = () => finish()
    const data = (chunk: Buffer) => {
      size += chunk.length
      if (size > 64 * 1024) return finish()
      const newline = chunk.indexOf(10)
      if (newline < 0) { chunks.push(chunk); return }
      if (newline !== chunk.length - 1) return finish()
      chunks.push(chunk.subarray(0, newline))
      try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { finish() }
    }
    signal.addEventListener('abort', abort, { once: true })
    stdin.on('data', data)
  })
}
