import type { ProfileMcpsResponse, ProfileSkillsResponse } from '@shared/types'
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { client } from '../../api/client'
import {
  fromSharedVarRows,
  toSharedVarRows,
  type ProfileSharedVarRow,
} from '../resource-env/ProfileSharedEnvEditor'
import { DraftResource } from './draft-resource'

type SecretClears = Record<string, string[]>
export interface SkillDraft extends ProfileSkillsResponse {
  clearSecrets: SecretClears
  skipConflictIds: string[]
}
export interface McpDraft extends ProfileMcpsResponse {
  clearSecrets: SecretClears
}

export const skillPayload = (draft: SkillDraft) => ({
  skills: draft.skills,
  skillEnv: draft.skillEnv.values,
  skillEnvRefs: draft.skillEnvRefs,
  clearSecrets: draft.clearSecrets,
  skipConflictIds: draft.skipConflictIds,
  executorType: draft.executorType,
})
export const mcpPayload = (draft: McpDraft) => ({
  mcps: draft.mcps,
  mcpEnv: draft.mcpEnv.values,
  mcpEnvRefs: draft.mcpEnvRefs,
  clearSecrets: draft.clearSecrets,
})

function resources(profileName: string) {
  const skills = new DraftResource<SkillDraft>(
    {
      templateId: null,
      executorType: 'dsh',
      skills: [],
      skillEnv: { values: {}, configuredSecrets: {} },
      skillEnvRefs: {},
      sharedEnv: [],
      availableSkills: [],
      conflicts: [],
      clearSecrets: {},
      skipConflictIds: [],
    },
    async () => ({ ...(await client.profileSkills(profileName)), clearSecrets: {}, skipConflictIds: [] }),
    {
      compare: skillPayload,
      preserve: (server, draft) => ({
        ...server,
        ...skillPayload(draft),
        skillEnv: { ...server.skillEnv, values: draft.skillEnv.values },
      }),
    },
  )
  const mcps = new DraftResource<McpDraft>(
    {
      mcps: [],
      mcpEnv: { values: {}, configuredSecrets: {} },
      mcpEnvRefs: {},
      sharedEnv: [],
      availableMcps: [],
      executorType: 'dsh',
      clearSecrets: {},
    },
    async () => ({ ...(await client.profileMcps(profileName)), clearSecrets: {} }),
    {
      compare: mcpPayload,
      preserve: (server, draft) => ({
        ...server,
        ...mcpPayload(draft),
        mcpEnv: { ...server.mcpEnv, values: draft.mcpEnv.values },
      }),
    },
  )
  const shared = new DraftResource<ProfileSharedVarRow[]>(
    [],
    async () => toSharedVarRows((await client.profileSharedEnv(profileName)).sharedEnv),
    { compare: fromSharedVarRows },
  )
  return { skills, mcps, shared }
}

/** 三个保存入口拥有独立快照；父页面刷新其它配置不会重置这里的草稿。 */
export function useEnvironmentDrafts(profileName: string) {
  const stores = useMemo(() => resources(profileName), [profileName])
  const skills = useSyncExternalStore(stores.skills.subscribe, stores.skills.getSnapshot)
  const mcps = useSyncExternalStore(stores.mcps.subscribe, stores.mcps.getSnapshot)
  const shared = useSyncExternalStore(stores.shared.subscribe, stores.shared.getSnapshot)
  useEffect(() => {
    void Promise.all([stores.skills.reload(), stores.mcps.reload(), stores.shared.reload()])
    return () => {
      stores.skills.cancelPending()
      stores.mcps.cancelPending()
      stores.shared.cancelPending()
    }
  }, [stores])
  return { stores, skills, mcps, shared }
}
