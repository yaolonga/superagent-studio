import type { ResourceRouteContext } from './resource-context.js'
import { getProfileMcpsState } from '../services/mcps/bindings.js'
import { getProfileSkillsState } from '../services/skills/bindings.js'
import {
  applyWorkflowTemplateToProfile,
  getProfileSharedEnvState,
  saveProfileMcpsConfig,
  saveProfileSharedEnv,
  saveProfileSkillsConfig,
} from '../services/profile.js'

export async function routeProfileResources(
  context: ResourceRouteContext,
  name: string,
  action: string,
  input: any,
): Promise<boolean> {
  const { req, res, readBody, json } = context
  if (action === 'skills') {
    if (req.method === 'GET') {
      json(res, 200, getProfileSkillsState(name))
      return true
    }
    if (req.method === 'POST') {
      json(res, 200, await saveProfileSkillsConfig(name, input))
      return true
    }
  }
  if (action === 'mcps') {
    if (req.method === 'GET') {
      json(res, 200, getProfileMcpsState(name))
      return true
    }
    if (req.method === 'POST') {
      json(res, 200, await saveProfileMcpsConfig(name, input))
      return true
    }
  }
  if (action === 'shared-env') {
    if (req.method === 'GET') {
      json(res, 200, getProfileSharedEnvState(name))
      return true
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      const bodyInput = req.method === 'PUT' ? await readBody(req) : input
      json(res, 200, await saveProfileSharedEnv(name, bodyInput))
      return true
    }
  }
  if (action === 'apply-template' && req.method === 'POST') {
    json(res, 200, await applyWorkflowTemplateToProfile(name, input))
    return true
  }
  return false
}
