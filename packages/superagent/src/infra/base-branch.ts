/** Resolves the effective target base branch from explicit configuration or `DSH_SUPERAGENT_BASE_BRANCH`. */
export function resolveBaseBranch(configured?: string): string {
  return configured?.trim() || process.env.DSH_SUPERAGENT_BASE_BRANCH?.trim() || ''
}
