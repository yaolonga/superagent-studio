import { posix } from 'node:path'
import type { McpServerDefinition, McpSummary } from '../../../shared/types.js'
import { readProject } from '../../infra/dsh-client.js'
import { PATHS } from '../../infra/exec.js'
import { rtExists, rtMkdir, rtRemoveFileSync, rtWriteText } from '../../infra/runtime.js'
import {
  assertValidMcpId,
  normalizeMcpDefinition,
  getMcp,
  listProfileNames,
  parseImportedMcps,
} from './definitions.js'
import { syncProfileMcpsAndEnv } from './bindings.js'

export async function saveMcp(
  input: Partial<McpServerDefinition> & { id: string },
): Promise<{ mcp: McpSummary; syncedProfiles: string[] }> {
  const normalized = normalizeMcpDefinition(input)
  rtMkdir(PATHS.mcpsDir)
  rtWriteText(posix.join(PATHS.mcpsDir, `${normalized.id}.json`), `${JSON.stringify(normalized, null, 2)}\n`)
  const syncedProfiles: string[] = []
  for (const profileName of listProfileNames()) {
    const project = readProject(profileName)
    if (!(project.mcps ?? []).includes(normalized.id)) continue
    await syncProfileMcpsAndEnv(profileName, {
      mcps: project.mcps ?? [],
      mcpEnvInput: project.mcpEnv ?? {},
      replaceEnv: true,
    })
    syncedProfiles.push(profileName)
  }
  return { mcp: getMcp(normalized.id), syncedProfiles }
}

export async function importMcpsJson(rawPayload: unknown): Promise<{ imported: McpSummary[] }> {
  const defs = parseImportedMcps(rawPayload)
  const imported: McpSummary[] = []
  for (const def of defs) {
    const res = await saveMcp(def)
    imported.push(res.mcp)
  }
  return { imported }
}

export async function deleteMcp(mcpId: string): Promise<{ deleted: string; unlinkedProfiles: string[] }> {
  const id = assertValidMcpId(mcpId)
  const file = posix.join(PATHS.mcpsDir, `${id}.json`)
  if (!rtExists(file)) throw new Error(`MCP 服务 ${id} 不存在`)
  const unlinkedProfiles: string[] = []
  for (const profileName of listProfileNames()) {
    const project = readProject(profileName)
    const mcps = project.mcps ?? []
    if (!mcps.includes(id)) continue
    unlinkedProfiles.push(profileName)
    const nextMcps = mcps.filter((m) => m !== id)
    const nextEnv = { ...(project.mcpEnv ?? {}) }
    delete nextEnv[id]
    await syncProfileMcpsAndEnv(profileName, {
      mcps: nextMcps,
      mcpEnvInput: nextEnv,
      replaceEnv: true,
    })
  }
  rtRemoveFileSync(file)
  return { deleted: id, unlinkedProfiles }
}

export async function batchDeleteMcps(
  ids: string[],
): Promise<{ deleted: string[]; unlinkedProfiles: string[] }> {
  const cleanIds = [...new Set(ids.map((id) => assertValidMcpId(id)))]
  const deleted: string[] = []
  const unlinked = new Set<string>()
  for (const id of cleanIds) {
    if (!rtExists(posix.join(PATHS.mcpsDir, `${id}.json`))) continue
    const res = await deleteMcp(id)
    deleted.push(res.deleted)
    for (const p of res.unlinkedProfiles) unlinked.add(p)
  }
  return { deleted, unlinkedProfiles: [...unlinked] }
}
