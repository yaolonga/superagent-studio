import { agentModelTestInput, modelTestFailure } from '@superagent-studio/contracts/agent-model-test'
import { portableModel } from '@superagent-studio/contracts/agent-defaults'
import { MANAGEMENT_ACTION_BYTES } from '@superagent-studio/contracts/management-preview'
import { z } from 'zod'
import { defaultLocalProviderCatalog } from '../../providers/registry.ts'
import { MAX_AGENT_CONFIG_BYTES, nodeAgentConfigResponse, type NodeAgentConfigForm } from './agent-config-protocol.ts'
import type { NodeAgentConfigService } from './agent-config.ts'
import { inspectManagedCli, installManagedCli, uninstallManagedCli } from './cli-installer.ts'
import { runAgentModelTest } from './model-test.ts'
import {
  fetchAgentModelProviderModels, getAgentModelProviderView, ProviderEndpointChanged, saveAgentModelProviderConfig,
  syncAgentHostManagedHomes, type AgentModelProviderView,
} from './provider-model-config.ts'

export { providerManagementInfo } from './providers.ts'

export interface ProviderOperationSource {
  stateDir: string
  nodeId: string
  nodeAgentConfig: NodeAgentConfigService
  refresh(): Promise<void>
  runningCount(): number
}

/** Only operator-safe messages may cross the management RPC boundary. */
export class ProviderOperationError extends Error {}

const endpoint = z.strictObject({
  api: z.string().min(1).max(48),
  baseURL: z.string().trim().max(2048).refine(value => {
    try {
      const url = new URL(value)
      return ['http:', 'https:'].includes(url.protocol) && !url.search && !url.hash && !url.username && !url.password
    } catch { return false }
  }),
  apiKey: z.string().trim().max(8192).regex(/^[^\r\n]*$/).optional(),
})
const modelProvider = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('cli') }),
  endpoint.extend({
    mode: z.literal('provider'), providerName: z.string().max(80).regex(/^[^\r\n]*$/).optional(),
    model: portableModel.unwrap(), models: z.array(portableModel.unwrap()).max(100).optional(),
  }),
])

/** Local file previews may contain unmanaged entries or absolute paths. Never relay them. */
function publicForm(view: AgentModelProviderView) {
  const { providerId, supported, mode, providerName, api, supportedApis, baseURL, hasApiKey,
    model, models, configFormatHint, note, updatedAt } = view
  return {
    providerId, supported, mode, providerName, api, supportedApis,
    baseURL: endpoint.shape.baseURL.safeParse(baseURL).data ?? '', hasApiKey, apiKeyPreview: hasApiKey ? '***' : '',
    model, models, configFormatHint, note, updatedAt, previewFiles: [],
    configHome: mode === 'provider' ? '节点托管目录' : 'CLI 原生目录',
  }
}

const testing = new WeakSet<NodeAgentConfigService>()

/** Trim only suggestions, never settings or the choices for the selected and inherited models. */
function boundedCatalog<T extends { models: readonly string[]; modelChoices?: NodeAgentConfigForm['modelChoices'] }>(
  form: T, preserve: unknown[] = [],
) {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
  let excess = bytes({ ok: true, value: { ok: true, result: form } }) - MANAGEMENT_ACTION_BYTES
  if (excess <= 0) return form
  const removed = new Set<string>()
  for (let i = form.models.length - 1; i >= 0 && excess > 0; i--) {
    const id = form.models[i]!
    if (preserve.includes(id)) continue
    removed.add(id)
    excess -= bytes(id)
    for (const choice of form.modelChoices ?? []) if (choice.model === id) excess -= bytes(choice)
  }
  return { ...form, models: form.models.filter(id => !removed.has(id)),
    ...(form.modelChoices ? { modelChoices: form.modelChoices.filter(choice => !removed.has(choice.model)) } : {}) }
}

/** Called only after the transport authorizes the connection and selects the actor. */
export async function runProviderOperation(
  source: ProviderOperationSource,
  actor: string,
  command: { action: string; providerId: string; body?: Record<string, unknown> },
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  signal.throwIfAborted()
  const { action, providerId, body = {} } = command
  const { stateDir, nodeAgentConfig } = source
  const provider = defaultLocalProviderCatalog.get(providerId)
  if (!provider) throw new ProviderOperationError('节点没有注册该智能体。')
  switch (action) {
    case 'config.get':
      return nodeAgentConfigResponse(() => {
        const form = nodeAgentConfig.get({ providerId })
        return boundedCatalog(form, [form.nativeDefaultModel, form.effective.model, form.snapshot.values.model])
      })
    case 'config.apply':
      if (Buffer.byteLength(JSON.stringify(body)) > MAX_AGENT_CONFIG_BYTES) throw new ProviderOperationError('配置请求过大。')
      return nodeAgentConfigResponse(() => nodeAgentConfig.apply(actor, { ...body, providerId }))
    case 'modelTest.run': {
      const input = agentModelTestInput.safeParse({ ...body, providerId })
      if (!input.success) throw new ProviderOperationError('模型测试请求无效。')
      if (!provider.modelTest) throw new ProviderOperationError('该智能体暂不支持模型测试。')
      if (testing.has(nodeAgentConfig)) return { ok: true, result: modelTestFailure(providerId, 'busy') }
      testing.add(nodeAgentConfig)
      try {
        syncAgentHostManagedHomes(stateDir)
        const runtime = await provider.discovery?.probe({ stateDir, signal })
        signal.throwIfAborted()
        if (runtime?.state !== 'available' || !runtime.binaryPath) return { ok: true, result: modelTestFailure(providerId, 'notInstalled') }
        const result = await runAgentModelTest(input.data, {
          binary: runtime.binaryPath, nodeId: source.nodeId,
          resolveNodeOptions: spec => nodeAgentConfig.resolve(spec)?.values,
        }, signal)
        return { ok: true, result }
      } catch {
        return { ok: true, result: modelTestFailure(providerId, signal.aborted ? 'cancelled' : 'agentFailed') }
      } finally { testing.delete(nodeAgentConfig) }
    }
    case 'modelProvider.get':
      try { return publicForm(getAgentModelProviderView(stateDir, providerId)) }
      catch { throw new ProviderOperationError('无法读取该智能体的模型 Provider。') }
    case 'modelProvider.save': {
      const input = modelProvider.safeParse(body)
      if (!input.success) throw new ProviderOperationError('请检查模型服务的协议、地址和模型 ID，地址不能包含凭据或查询参数。')
      let view: AgentModelProviderView
      try { view = saveAgentModelProviderConfig(stateDir, providerId, input.data) }
      catch (error) {
        throw new ProviderOperationError(error instanceof ProviderEndpointChanged ? error.message : '保存失败，请检查智能体支持的协议、密钥和节点写入权限。')
      }
      await source.refresh().catch(() => {})
      return { ok: true, config: publicForm(view), message: '模型 Provider 配置已保存。' }
    }
    case 'modelProvider.fetch': {
      const input = endpoint.safeParse(body)
      if (!input.success) throw new ProviderOperationError('请检查模型服务的协议和地址，地址不能包含凭据或查询参数。')
      try {
        const result = await fetchAgentModelProviderModels(stateDir, providerId, input.data, globalThis.fetch, signal)
        return boundedCatalog({ ok: true, models: result.models })
      } catch (error) {
        throw new ProviderOperationError(error instanceof ProviderEndpointChanged ? error.message : '拉取模型失败，请检查服务地址、协议和密钥，或手动填写模型 ID。')
      }
    }
    case 'cli.install':
    case 'cli.uninstall': {
      if (Object.keys(body).length) throw new ProviderOperationError('安装或卸载不接受额外参数。')
      if (source.runningCount() || testing.has(nodeAgentConfig)) throw new ProviderOperationError('节点有运行中的任务，请稍后再操作。')
      const install = action === 'cli.install'
      const managed = inspectManagedCli(stateDir, providerId)
      if (!managed.installable || (!install && !managed.managedInstalled)) throw new ProviderOperationError('此 CLI 不能通过节点托管安装或卸载。')
      try {
        const update = install ? installManagedCli : uninstallManagedCli
        await update(stateDir, providerId)
      } catch { throw new ProviderOperationError('CLI 操作失败，请检查节点的 npm 环境、网络和安装权限。') }
      await source.refresh().catch(() => {})
      return { ok: true, providerId, message: install ? '已安装或更新该 CLI。' : '已卸载该 CLI。' }
    }
    default: throw new ProviderOperationError('节点不支持该智能体管理操作。')
  }
}
