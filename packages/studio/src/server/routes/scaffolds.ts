import type { ResourceRouteContext } from './resource-context.js'
import {
  deleteScaffold,
  getScaffoldDetail,
  listScaffoldTree,
  listScaffolds,
  readScaffoldCover,
  readScaffoldFile,
  searchScaffoldFiles,
} from '../services/scaffolds/catalog.js'
import {
  checkScaffoldTools,
  initializeEmptyRepoFromScaffold,
  previewScaffold,
} from '../services/scaffolds/engine.js'
import {
  checkScaffoldGitUpdate,
  exportScaffoldFromSource,
  importScaffoldArchive,
  importScaffoldFromGit,
  syncScaffoldFromGit,
} from '../services/scaffolds/sources.js'

/** 项目开发模板（脚手架）路由；鉴权由 server/index.ts 入口统一完成。 */
export async function routeScaffolds(context: ResourceRouteContext): Promise<boolean> {
  const { req, res, url, readBody, readRawBody, json } = context
  if (!url.pathname.startsWith('/api/scaffolds')) return false

  if (url.pathname === '/api/scaffolds' && req.method === 'GET') {
    json(res, 200, { scaffolds: listScaffolds() })
    return true
  }

  if (url.pathname === '/api/scaffolds/import/archive' && req.method === 'POST') {
    const buffer = await readRawBody(req)
    const filename = url.searchParams.get('filename') || 'template.zip'
    const conflictPolicy = (url.searchParams.get('conflictPolicy') || 'error') as 'error' | 'overwrite' | 'rename'
    const newId = url.searchParams.get('newId') || undefined
    json(res, 200, { scaffold: await importScaffoldArchive(buffer, filename, { conflictPolicy, newId }) })
    return true
  }

  if (url.pathname === '/api/scaffolds/import/git' && req.method === 'POST') {
    const body = await readBody(req)
    const provider = body?.provider === 'gitea' ? 'gitea' : 'github'
    json(res, 200, {
      scaffold: await importScaffoldFromGit({
        provider,
        baseUrl: typeof body?.baseUrl === 'string' ? body.baseUrl : undefined,
        repo: String(body?.repo ?? ''),
        ref: typeof body?.ref === 'string' ? body.ref : undefined,
        subpath: typeof body?.subpath === 'string' ? body.subpath : undefined,
        identityRef: typeof body?.identityRef === 'string' ? body.identityRef : undefined,
        id: typeof body?.id === 'string' ? body.id : undefined,
        name: typeof body?.name === 'string' ? body.name : undefined,
        conflictPolicy: body?.conflictPolicy === 'overwrite' || body?.conflictPolicy === 'rename'
          ? body.conflictPolicy
          : 'error',
      }),
    })
    return true
  }

  if (url.pathname === '/api/scaffolds/export' && req.method === 'POST') {
    const body = await readBody(req)
    const sourceType = body?.sourceType === 'directory' ? 'directory' : 'project'
    json(res, 200, {
      scaffold: await exportScaffoldFromSource({
        sourceType,
        projectId: typeof body?.projectId === 'string' ? body.projectId : undefined,
        directory: typeof body?.directory === 'string' ? body.directory : undefined,
        id: String(body?.id ?? ''),
        name: typeof body?.name === 'string' ? body.name : undefined,
        description: typeof body?.description === 'string' ? body.description : undefined,
        tags: Array.isArray(body?.tags) ? body.tags.map(String) : undefined,
        templatizeToken: typeof body?.templatizeToken === 'string' ? body.templatizeToken : undefined,
        conflictPolicy: body?.conflictPolicy === 'overwrite' || body?.conflictPolicy === 'rename'
          ? body.conflictPolicy
          : 'error',
      }),
    })
    return true
  }

  const coverMatch = /^\/api\/scaffolds\/([^/]+)\/cover$/.exec(url.pathname)
  if (coverMatch && req.method === 'GET') {
    const id = decodeURIComponent(coverMatch[1]!)
    const cover = readScaffoldCover(id)
    if (!cover) {
      json(res, 404, { error: '模板封面不存在' })
      return true
    }
    res.writeHead(200, {
      'content-type': cover.contentType,
      'content-length': String(cover.buffer.byteLength),
      'cache-control': 'private, max-age=300',
      'x-content-type-options': 'nosniff',
    })
    res.end(cover.buffer)
    return true
  }

  const treeMatch = /^\/api\/scaffolds\/([^/]+)\/tree$/.exec(url.pathname)
  if (treeMatch && req.method === 'GET') {
    const id = decodeURIComponent(treeMatch[1]!)
    const q = url.searchParams.get('q')?.trim() ?? ''
    if (q) {
      json(res, 200, { query: q, ...searchScaffoldFiles(id, q, 100) })
      return true
    }
    const dirPath = url.searchParams.get('path') ?? ''
    json(res, 200, { path: dirPath, entries: listScaffoldTree(id, dirPath) })
    return true
  }

  const fileMatch = /^\/api\/scaffolds\/([^/]+)\/file$/.exec(url.pathname)
  if (fileMatch && req.method === 'GET') {
    const id = decodeURIComponent(fileMatch[1]!)
    json(res, 200, readScaffoldFile(id, url.searchParams.get('path') ?? ''))
    return true
  }

  const toolsMatch = /^\/api\/scaffolds\/([^/]+)\/check-tools$/.exec(url.pathname)
  if (toolsMatch && req.method === 'POST') {
    const id = decodeURIComponent(toolsMatch[1]!)
    const detail = getScaffoldDetail(id)
    json(res, 200, { tools: await checkScaffoldTools(detail.manifest.requiredTools) })
    return true
  }

  const updateCheckMatch = /^\/api\/scaffolds\/([^/]+)\/check-update$/.exec(url.pathname)
  if (updateCheckMatch && req.method === 'POST') {
    const id = decodeURIComponent(updateCheckMatch[1]!)
    json(res, 200, await checkScaffoldGitUpdate(id))
    return true
  }

  const syncMatch = /^\/api\/scaffolds\/([^/]+)\/sync$/.exec(url.pathname)
  if (syncMatch && req.method === 'POST') {
    const id = decodeURIComponent(syncMatch[1]!)
    json(res, 200, { scaffold: await syncScaffoldFromGit(id) })
    return true
  }

  const previewMatch = /^\/api\/scaffolds\/([^/]+)\/preview$/.exec(url.pathname)
  if (previewMatch && req.method === 'POST') {
    const id = decodeURIComponent(previewMatch[1]!)
    const body = await readBody(req).catch(() => ({}))
    const variables = body?.variables && typeof body.variables === 'object' && !Array.isArray(body.variables)
      ? body.variables
      : {}
    json(res, 200, previewScaffold(id, variables))
    return true
  }

  const initMatch = /^\/api\/scaffolds\/([^/]+)\/initialize$/.exec(url.pathname)
  if (initMatch && req.method === 'POST') {
    const id = decodeURIComponent(initMatch[1]!)
    const body = await readBody(req)
    const provider = body?.provider === 'gitea' ? 'gitea' : 'github'
    json(res, 200, await initializeEmptyRepoFromScaffold({
      scaffoldId: id,
      variables: body?.variables && typeof body.variables === 'object' && !Array.isArray(body.variables)
        ? body.variables
        : {},
      provider,
      baseUrl: typeof body?.baseUrl === 'string' ? body.baseUrl : undefined,
      repo: String(body?.repo ?? ''),
      identityRef: typeof body?.identityRef === 'string' ? body.identityRef : undefined,
      defaultBranch: typeof body?.defaultBranch === 'string' ? body.defaultBranch : undefined,
      createDevBranch: Boolean(body?.createDevBranch),
      commitMessage: typeof body?.commitMessage === 'string' ? body.commitMessage : undefined,
    }))
    return true
  }

  const itemMatch = /^\/api\/scaffolds\/([^/]+)$/.exec(url.pathname)
  if (itemMatch) {
    const id = decodeURIComponent(itemMatch[1]!)
    if (req.method === 'GET') {
      const lazy = url.searchParams.get('lazy') === '1'
      json(res, 200, { scaffold: getScaffoldDetail(id, { lazy }) })
      return true
    }
    if (req.method === 'DELETE') {
      json(res, 200, await deleteScaffold(id))
      return true
    }
  }

  json(res, 404, { error: 'scaffold route not found' })
  return true
}
