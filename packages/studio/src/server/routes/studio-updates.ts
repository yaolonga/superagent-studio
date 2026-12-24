import type { IncomingMessage, ServerResponse } from 'node:http'
import { checkStudioUpdates } from '../services/updates.js'
import {
  readStudioUpdateStatus,
  requestStudioRestart,
  retryStudioRestore,
  startStudioUpdate,
} from '../services/updates/studio/service.js'

interface RouteContext {
  json: (response: ServerResponse, status: number, body: unknown) => void
  readBody: (request: IncomingMessage) => Promise<any>
}

/** 由主路由统一鉴权；check 查询 Release，普通状态读取不访问网络或执行升级。 */
export async function routeStudioUpdates(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  context: RouteContext,
): Promise<boolean> {
  if (url.pathname === '/api/updates/studio/check' && req.method === 'GET') {
    context.json(res, 200, await checkStudioUpdates(url.searchParams.get('fresh') === '1'))
    return true
  }
  if (url.pathname === '/api/updates/studio' && req.method === 'GET') {
    context.json(res, 200, readStudioUpdateStatus())
    return true
  }
  if (url.pathname === '/api/updates/studio/apply' && req.method === 'POST') {
    const input = await context.readBody(req)
    if (input.tag !== undefined && typeof input.tag !== 'string') throw new Error('Release 标签必须是字符串')
    if (input.stopAndRestore !== undefined && typeof input.stopAndRestore !== 'boolean') {
      throw new Error('stopAndRestore 必须是布尔值')
    }
    context.json(res, 202, startStudioUpdate(input.tag, { stopAndRestore: input.stopAndRestore === true }))
    return true
  }
  if (url.pathname === '/api/updates/studio/retry-restore' && req.method === 'POST') {
    context.json(res, 202, retryStudioRestore())
    return true
  }
  if (url.pathname === '/api/updates/studio/restart' && req.method === 'POST') {
    const input = await context.readBody(req)
    if (typeof input.id !== 'string') throw new Error('缺少待应用的更新任务')
    // 先返回响应再请求退出，浏览器可以进入重连状态。
    const job = readStudioUpdateStatus().job
    if (!job || job.id !== input.id || job.phase !== 'ready') throw new Error('没有可重启应用的管理台更新')
    requestStudioRestart(input.id)
    context.json(res, 202, { ok: true })
    return true
  }
  return false
}
