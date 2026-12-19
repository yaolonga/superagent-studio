import { posix } from 'node:path'
import type { ProfileSourceSaveResponse } from '../../../shared/types.js'
import { readOverlay, readProject } from '../../infra/dsh-client.js'
import { PROJECTS, isPortListening } from '../../infra/exec.js'
import { rtExists, rtReadText, rtWriteText } from '../../infra/runtime.js'
import { profileSource, serviceAction, setSourceOverlayRow, validateSourcePayload, waitReady } from '../profile.js'

async function activateSource(name: string): Promise<ProfileSourceSaveResponse> {
  const pending = { saved: true, restarted: false, pendingRestart: true } as const
  try {
    const result = await serviceAction(name, 'restart')
    if (result.skipped) return { ...pending, warning: '服务重启已跳过' }
    if (!result.ok) return { ...pending, warning: '服务重启失败' }
    if (!(await waitReady(name, 30_000))) return { ...pending, warning: '服务尚未就绪' }
    return { saved: true, restarted: true, pendingRestart: false }
  } catch {
    return { ...pending, warning: '未能确认服务重启成功' }
  }
}

export async function saveProfileSource(
  name: string,
  input: Record<string, unknown>,
): Promise<ProfileSourceSaveResponse> {
  const id = String(input.id ?? '')
  const toggle = input.enabledRow
  if (!id || toggle !== false) validateSourcePayload(name, input)

  const { port } = readOverlay(name)
  const wasListening = Boolean(port && isPortListening(port))
  const overlayPath = posix.join(PROJECTS, name, 'machine.patch.yml')
  const previous = typeof toggle === 'boolean' && rtExists(overlayPath) ? rtReadText(overlayPath) : null
  let changed = false
  let serviceTouched = false
  let result: Record<string, unknown> = {}
  try {
    if (typeof toggle === 'boolean') changed = setSourceOverlayRow(name, id, toggle).changed
    if (toggle === false) {
      const project = { ...readProject(name), [id]: null }
      rtWriteText(posix.join(PROJECTS, name, 'project.json'), `${JSON.stringify(project, null, 2)}\n`)
      result = { disabled: true, sources: [] }
    } else {
      // 首次启用需要先加载插件，再通过它的管理 API 写入来源配置。
      if (changed || (port && !wasListening)) {
        serviceTouched = true
        const start = await serviceAction(name, wasListening ? 'restart' : 'start')
        if (start.skipped) {
          serviceTouched = false
          throw new Error('服务启动已跳过，请先启动服务再保存来源')
        }
        if (!start.ok) throw new Error(start.error || '启动服务失败')
        if (!(await waitReady(name, 30_000))) throw new Error('服务尚未就绪，来源未保存')
      }
      result = await profileSource(name, port, input)
    }
  } catch (error) {
    if (changed && previous !== null) {
      try {
        rtWriteText(overlayPath, previous)
        if (serviceTouched) {
          const restored = await serviceAction(name, wasListening ? 'restart' : 'stop')
          if (!restored.ok || restored.skipped) throw new Error('恢复服务失败')
        }
      } catch {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`${message}。未能完全恢复原状态，请检查服务和来源配置`)
      }
    }
    throw error
  }

  // 来源、策略和项目元数据已提交。重启失败时保留一致的磁盘配置，允许单独重试重启。
  const needsRestart = toggle !== false || (changed && wasListening)
  let status: ProfileSourceSaveResponse = { saved: true, restarted: false, pendingRestart: false }
  if (needsRestart) {
    status = input.restart === false
      ? { ...status, pendingRestart: true, warning: '已暂缓重启服务' }
      : await activateSource(name)
  }
  if (toggle === false && wasListening && !status.pendingRestart) {
    const current = await profileSource(name, port).catch(() => undefined)
    result.sources = current?.sources ?? []
  }
  return { ...result, ...status }
}
