/** Read-only storage & worktree usage API routes. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ExecutionHub } from '../services/execution-hub/hub.js'
import { getStorageOverview, scanAllStorage } from '../services/storage/store.js'

export async function routeStorage(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  context: {
    json(res: ServerResponse, status: number, body: unknown): void
    hub: ExecutionHub
  },
): Promise<boolean> {
  if (url.pathname === '/api/storage' && req.method === 'GET') {
    const overview = getStorageOverview(context.hub)
    if (!overview.scannedAt && !overview.scanning) {
      void scanAllStorage(context.hub).catch(() => {})
      context.json(res, 200, { ...overview, scanning: true })
      return true
    }
    context.json(res, 200, overview)
    return true
  }
  if (url.pathname === '/api/storage/scan' && req.method === 'POST') {
    try {
      const overview = await scanAllStorage(context.hub)
      context.json(res, 200, overview)
    } catch (error) {
      context.json(res, 500, { error: error instanceof Error ? error.message : '空间扫描失败' })
    }
    return true
  }
  return false
}
