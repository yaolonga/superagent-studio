import type { IncomingMessage, ServerResponse } from 'node:http'
import { checkManagerUpdates } from '../services/updates.js'
import {
  readManagerUpdateStatus,
  requestManagerRestart,
  startManagerUpdate,
} from '../services/updates/manager/service.js'

interface RouteContext {
  json: (response: ServerResponse, status: number, body: unknown) => void
  readBody: (request: IncomingMessage) => Promise<any>
}

/** 由主路由统一鉴权；check 查询 Release，普通状态读取不访问网络或执行升级。 */
export async function routeManagerUpdates(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  context: RouteContext,
): Promise<boolean> {
  if (url.pathname === '/api/updates/manager/check' && req.method === 'GET') {
    context.json(res, 200, await checkManagerUpdates(url.searchParams.get('fresh') === '1'))
    return true
  }
  if (url.pathname === '/api/updates/manager' && req.method === 'GET') {
    context.json(res, 200, readManagerUpdateStatus())
    return true
  }
  if (url.pathname === '/api/updates/manager/apply' && req.method === 'POST') {
    const input = await context.readBody(req)
    if (input.tag !== undefined && typeof input.tag !== 'string') throw new Error('Release 标签必须是字符串')
    context.json(res, 202, startManagerUpdate(input.tag))
    return true
  }
  if (url.pathname === '/api/updates/manager/restart' && req.method === 'POST') {
    const input = await context.readBody(req)
    if (typeof input.id !== 'string') throw new Error('缺少待应用的更新任务')
    // 先返回响应再请求退出，浏览器可以进入重连状态。
    const job = readManagerUpdateStatus().job
    if (!job || job.id !== input.id || job.phase !== 'ready') throw new Error('没有可重启应用的管理台更新')
    requestManagerRestart(input.id)
    context.json(res, 202, { ok: true })
    return true
  }
  return false
}
