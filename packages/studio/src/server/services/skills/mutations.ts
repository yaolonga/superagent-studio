import { posix } from 'node:path'
import { readProject } from '../../infra/dsh-client.js'
import { PATHS, PROJECTS } from '../../infra/exec.js'
import { rtExists, rtRemoveTree } from '../../infra/runtime.js'
import { assertValidSkillId, listProfileNames } from './catalog.js'
import { syncProfileSkillsAndEnv } from './bindings.js'

export async function deleteSkill(skillId: string): Promise<{ deleted: string; unlinkedProfiles: string[] }> {
  const id = assertValidSkillId(skillId)
  const dir = posix.join(PATHS.skillsDir, id)
  if (!rtExists(dir)) throw new Error(`技能 ${id} 不存在`)
  const unlinkedProfiles: string[] = []
  for (const profileName of listProfileNames()) {
    const project = readProject(profileName)
    const skills = project.skills ?? []
    if (!skills.includes(id) && !rtExists(posix.join(PROJECTS, profileName, 'skills', id))) continue
    unlinkedProfiles.push(profileName)
    const nextSkills = skills.filter((s) => s !== id)
    const nextEnv = { ...(project.skillEnv ?? {}) }
    delete nextEnv[id]
    await syncProfileSkillsAndEnv(profileName, {
      skills: nextSkills,
      skillEnvInput: nextEnv,
      replaceEnv: true,
    })
  }
  await rtRemoveTree(dir)
  return { deleted: id, unlinkedProfiles }
}

export async function batchDeleteSkills(
  ids: string[],
): Promise<{ deleted: string[]; unlinkedProfiles: string[] }> {
  const cleanIds = [...new Set(ids.map((id) => assertValidSkillId(id)))]
  const deleted: string[] = []
  const unlinked = new Set<string>()
  for (const id of cleanIds) {
    if (!rtExists(posix.join(PATHS.skillsDir, id))) continue
    const res = await deleteSkill(id)
    deleted.push(res.deleted)
    for (const p of res.unlinkedProfiles) unlinked.add(p)
  }
  return { deleted, unlinkedProfiles: [...unlinked] }
}
