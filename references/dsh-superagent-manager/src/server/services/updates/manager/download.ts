import { downloadGithubRelease, validateGithubReleaseTarget } from '../packages/release.js'

export { downloadPackageBytes as downloadManagerBytes } from '../packages/download.js'
export type { BoundedDownloadOptions } from '../packages/download.js'
export { MAX_RELEASE_ARCHIVE as MAX_MANAGER_ARCHIVE } from '../packages/release.js'
export type { GithubReleaseArchive as ManagerReleaseArchive } from '../packages/release.js'

export function validateManagerTarget(repo: string, tag: string): string {
  try { return validateGithubReleaseTarget(repo, tag) } catch (error) {
    throw new Error(`管理台${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function downloadManagerRelease(repo: string, tag: string, proxy?: string) {
  validateManagerTarget(repo, tag)
  return downloadGithubRelease(repo, tag, 'dsh-superagent-manager', proxy)
}
