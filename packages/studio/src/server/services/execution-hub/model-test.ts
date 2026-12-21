import type { IncomingMessage, ServerResponse } from 'node:http'
import { AgentModelTestHttpError, handleModelTest, MODEL_TEST_AGENT_ID } from '../agent-model-test-protocol.js'
import type { ExecutionHub } from './hub.js'

interface RouteContext {
  readBody(req: IncomingMessage, limit?: number): Promise<unknown>
  json(res: ServerResponse, status: number, body: unknown): void
  managerAuthorized?: boolean
}

export function routeHubModelTest(req: IncomingMessage, res: ServerResponse, url: URL, hub: ExecutionHub, context: RouteContext) {
  const route = /^\/api\/execution-hub\/nodes\/([^/]+)\/agents\/([^/]+)\/model-test$/.exec(url.pathname)
  if (!route || req.method !== 'POST') return false
  if (!context.managerAuthorized) {
    context.json(res, 401, { code: 'unauthorized', error: '请先登录 SuperAgent Studio。' })
    return true
  }
  return handleModelTest(req, res, context, (request, signal) => {
    const [, encodedNodeId, providerId] = route
    const executorId = url.searchParams.get('executorClientId')
    const incarnation = url.searchParams.get('nodeIncarnation')
    const invalid = () => new AgentModelTestHttpError(400, 'invalidRequest', '模型测试请求中的节点身份无效。')
    let nodeId: string
    try { nodeId = decodeURIComponent(encodedNodeId!) }
    catch { throw invalid() }
    if (!nodeId.trim() || nodeId.length > 160 || !executorId || executorId.length > 160 || !incarnation || incarnation.length > 160
      || !MODEL_TEST_AGENT_ID.test(providerId!)) throw invalid()
    return hub.testAgentModel(nodeId, executorId, incarnation, providerId!, request, signal)
  })
}
