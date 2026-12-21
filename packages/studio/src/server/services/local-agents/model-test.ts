import { createRequire } from 'node:module'
import { posix } from 'node:path'
import type { AgentModelTestProvider, AgentModelTestRequest } from '../../../shared/agent-model-test.js'
import type { LocalAgentProbeOutcome } from '../../../shared/types.js'
import { PATHS, RUNTIME_BASE_ENV, proxyEnv, run } from '../../infra/exec.js'
import { RUNTIME_HOME, rtSpawn, toRuntimePath } from '../../infra/runtime.js'
import {
  AgentModelTestHttpError,
  MODEL_TEST_WAIT_MS,
  readModelTestCapability,
  readModelTestResult,
} from '../agent-model-test-protocol.js'
import type { AgentRuntimeRegistry } from './registry.js'

const node = posix.join(PATHS.node, 'bin', 'node')
const entry = toRuntimePath(createRequire(import.meta.url).resolve('@superagent-studio/agent-host/cli'))
let cached: { until: number; providers: Promise<AgentModelTestProvider[]> } | undefined
let testing = false

function capabilities(): Promise<AgentModelTestProvider[]> {
  if (!cached || cached.until <= Date.now()) {
    const providers = (async () => {
      try {
        const reply = await run(node, [entry, 'model-test', '--capabilities'], 5000, {}, undefined, 32 * 1024)
        return reply.ok ? readModelTestCapability(JSON.parse(reply.stdout))?.providers ?? [] : []
      } catch { return [] }
    })()
    cached = { until: Date.now() + 5000, providers }
  }
  return cached.providers
}

export async function withLocalModelTestCapability(agent: LocalAgentProbeOutcome): Promise<LocalAgentProbeOutcome> {
  if (!agent.available) return agent
  const capability = (await capabilities()).find(item => item.providerId === agent.id)
  return capability ? { ...agent, agentModelTest: { modelOverride: capability.modelOverride } } : agent
}

export async function testLocalAgentModel(registry: AgentRuntimeRegistry, id: string, request: AgentModelTestRequest, signal: AbortSignal) {
  if (testing) throw new AgentModelTestHttpError(409, 'busy', '本机正在测试模型，请等本次测试结束后再试。')
  testing = true
  try {
    signal.throwIfAborted()
    const available = await capabilities()
    const capability = available.find(item => item.providerId === id)
    if (!capability) throw new AgentModelTestHttpError(409, 'unsupportedProvider',
      available.length ? '该智能体未提供模型测试能力。' : '请先安装或更新支持模型测试的 SuperAgent 插件。')
    if (request.model && !capability.modelOverride) throw new AgentModelTestHttpError(400, 'modelOverrideUnsupported', '该智能体不支持临时指定模型。')
    const runtime = await registry.modelTestRuntime(id)
    if (!runtime) throw new AgentModelTestHttpError(409, 'notInstalled', '找不到该智能体的可执行文件，请检查安装。')
    signal.throwIfAborted()
    const PATH = [...new Set([posix.dirname(runtime.binary), ...runtime.pathDirs, ...RUNTIME_BASE_ENV.PATH!.split(':')])].join(':')
    return await startModelTest({ request: { ...request, providerId: id }, binary: runtime.binary,
      executionDefaults: runtime.defaults, environment: { ...proxyEnv(), ...runtime.env, PATH } }, id, signal)
  } finally { testing = false }
}

function startModelTest(invocation: object, providerId: string, signal: AbortSignal) {
  const input = `${JSON.stringify(invocation)}\n`
  if (Buffer.byteLength(input) > 64 * 1024) throw new AgentModelTestHttpError(409, 'invalidConfiguration', '智能体的本机运行配置超过模型测试上限。')
  // The interactive login terminal uses the configured runtime user, which can differ from WSL's default user.
  const child = rtSpawn(node, [entry, 'model-test'], { env: { ...RUNTIME_BASE_ENV, HOME: RUNTIME_HOME } })
  return new Promise<ReturnType<typeof readModelTestResult>>((resolve, reject) => {
    let stdout = ''
    let forcedStop: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    let tooLarge = false
    const cancel = () => {
      if (forcedStop) return
      // EOF reaches the Linux helper even when the immediate child is wsl.exe.
      child.stdin?.end()
      forcedStop = setTimeout(() => { child.kill() }, 8000)
    }
    const timeout = setTimeout(() => { timedOut = true; cancel() }, MODEL_TEST_WAIT_MS)
    signal.addEventListener('abort', cancel, { once: true })
    child.stdout?.setEncoding('utf8').on('data', chunk => {
      if (!tooLarge) stdout += chunk
      if (stdout.length > 16 * 1024) { tooLarge = true; cancel() }
    })
    child.stderr?.resume()
    child.stdin?.on('error', () => {})
    child.once('error', () => reject(new AgentModelTestHttpError(503, 'unavailable', '无法启动本机 AgentHost，请检查运行环境和插件版本。')))
    child.once('close', code => {
      signal.removeEventListener('abort', cancel)
      clearTimeout(timeout)
      clearTimeout(forcedStop)
      if (signal.aborted) reject(signal.reason)
      else if (timedOut) reject(new AgentModelTestHttpError(504, 'timedOut', '等待本机 AgentHost 返回测试结果超时。'))
      else if (tooLarge || code !== 0) reject(new AgentModelTestHttpError(502, 'testFailed', '本机 AgentHost 无法完成模型测试，请检查运行环境和插件版本。'))
      else {
        try { resolve(readModelTestResult(JSON.parse(stdout.trim()), providerId)) }
        catch (error) { reject(error instanceof AgentModelTestHttpError ? error : new AgentModelTestHttpError(502, 'invalidReply', '本机 AgentHost 返回了无效的测试结果。')) }
      }
    })
    if (signal.aborted) cancel()
    else child.stdin?.write(input)
  })
}
