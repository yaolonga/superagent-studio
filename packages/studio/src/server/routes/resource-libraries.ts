import type { ResourceRouteContext } from './resource-context.js'
import { getMcp, listMcps } from '../services/mcps/definitions.js'
import { batchDeleteMcps, deleteMcp, importMcpsJson, saveMcp } from '../services/mcps/mutations.js'
import { testMcpConnection } from '../services/mcps/probe.js'
import { importSkillArchive } from '../services/skills/archives.js'
import { checkSkillConflicts } from '../services/skills/bindings.js'
import {
  createSkillDir,
  createSkillScaffold,
  createSkillWithFiles,
  deleteSkillEntry,
  getSkillDetail,
  listSkills,
  readSkillFile,
  saveSkillFile,
} from '../services/skills/catalog.js'
import { batchDeleteSkills, deleteSkill } from '../services/skills/mutations.js'
import { batchDeleteTemplates, deleteTemplate, listTemplates, saveTemplate } from '../services/templates.js'

/** 统一技能、MCP 与模板库路由；鉴权由入口完成。 */
export async function routeResourceLibraries(context: ResourceRouteContext): Promise<boolean> {
  const { req, res, url, readBody, readRawBody, json, assertProfileName } = context
  if (req.method === 'GET' && url.pathname === '/api/skills') {
    json(res, 200, { skills: listSkills() })
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/skills/scaffold') {
    const input = await readBody(req)
    json(res, 200, { skill: createSkillScaffold(input) })
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/skills/create') {
    const input = await readBody(req)
    json(res, 200, { skill: createSkillWithFiles(input) })
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/skills/batch-delete') {
    const input = await readBody(req)
    json(res, 200, await batchDeleteSkills(Array.isArray(input.ids) ? input.ids.map(String) : []))
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/skills/upload') {
    const buffer = await readRawBody(req)
    const filename = url.searchParams.get('filename') ?? 'skill.zip'
    const conflictPolicy = (url.searchParams.get('conflictPolicy') || 'error') as
      | 'error'
      | 'overwrite'
      | 'rename'
    const newId = url.searchParams.get('newId') || undefined
    json(res, 200, await importSkillArchive(buffer, filename, { conflictPolicy, newId }))
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/skills/check-conflicts') {
    const input = await readBody(req)
    json(res, 200, {
      conflicts: checkSkillConflicts(
        input.profileName ? assertProfileName(String(input.profileName)) : null,
        Array.isArray(input.skills) ? input.skills.map(String) : [],
        input.cloneDir ? String(input.cloneDir) : null,
      ),
    })
    return true
  }
  const skillMkdirMatch = /^\/api\/skills\/([^/]+)\/mkdir$/.exec(url.pathname)
  if (skillMkdirMatch && req.method === 'POST') {
    const skillId = decodeURIComponent(skillMkdirMatch[1])
    const input = await readBody(req)
    json(res, 200, createSkillDir(skillId, String(input.path ?? '')))
    return true
  }
  const skillFileMatch = /^\/api\/skills\/([^/]+)\/file$/.exec(url.pathname)
  if (skillFileMatch) {
    const skillId = decodeURIComponent(skillFileMatch[1])
    if (req.method === 'GET') {
      json(res, 200, readSkillFile(skillId, url.searchParams.get('path') ?? ''))
      return true
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      const input = await readBody(req)
      json(res, 200, saveSkillFile(skillId, String(input.path ?? ''), String(input.content ?? '')))
      return true
    }
    if (req.method === 'DELETE') {
      json(res, 200, await deleteSkillEntry(skillId, url.searchParams.get('path') ?? ''))
      return true
    }
  }
  const skillItemMatch = /^\/api\/skills\/([^/]+)$/.exec(url.pathname)
  if (skillItemMatch) {
    const skillId = decodeURIComponent(skillItemMatch[1])
    if (req.method === 'GET') {
      json(res, 200, { skill: getSkillDetail(skillId) })
      return true
    }
    if (req.method === 'DELETE') {
      json(res, 200, await deleteSkill(skillId))
      return true
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/mcps') {
    json(res, 200, { mcps: listMcps() })
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/mcps/save') {
    const input = await readBody(req)
    json(res, 200, await saveMcp(input))
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/mcps/import') {
    const input = await readBody(req)
    json(res, 200, await importMcpsJson(input.raw ?? input))
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/mcps/batch-delete') {
    const input = await readBody(req)
    json(res, 200, await batchDeleteMcps(Array.isArray(input.ids) ? input.ids.map(String) : []))
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/mcps/test') {
    const input = await readBody(req)
    json(res, 200, await testMcpConnection(input))
    return true
  }
  const mcpItemMatch = /^\/api\/mcps\/([^/]+)$/.exec(url.pathname)
  if (mcpItemMatch) {
    const mcpId = decodeURIComponent(mcpItemMatch[1])
    if (req.method === 'GET') {
      json(res, 200, { mcp: getMcp(mcpId) })
      return true
    }
    if (req.method === 'DELETE') {
      json(res, 200, await deleteMcp(mcpId))
      return true
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/templates') {
    json(res, 200, { templates: listTemplates() })
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/templates') {
    const input = await readBody(req)
    const knownSkillIds = listSkills().map((s) => s.id)
    const knownMcpIds = listMcps().map((m) => m.id)
    json(res, 200, { template: saveTemplate(input, { knownSkillIds, knownMcpIds }) })
    return true
  }
  if (req.method === 'POST' && url.pathname === '/api/templates/batch-delete') {
    const input = await readBody(req)
    json(res, 200, batchDeleteTemplates(Array.isArray(input.ids) ? input.ids.map(String) : []))
    return true
  }
  const templateItemMatch = /^\/api\/templates\/([^/]+)$/.exec(url.pathname)
  if (templateItemMatch && req.method === 'DELETE') {
    json(res, 200, deleteTemplate(decodeURIComponent(templateItemMatch[1])))
    return true
  }
  return false
}
