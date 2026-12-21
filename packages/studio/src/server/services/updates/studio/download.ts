import { downloadGithubRelease, validateGithubReleaseTarget } from '../packages/release.js'
import { STUDIO_RELEASE_ASSET_PREFIX } from './identity.js'

export { downloadPackageBytes as downloadStudioBytes } from '../packages/download.js'
export type { BoundedDownloadOptions } from '../packages/download.js'
export { MAX_RELEASE_ARCHIVE as MAX_STUDIO_ARCHIVE } from '../packages/release.js'
export type { GithubReleaseArchive as StudioReleaseArchive } from '../packages/release.js'

export function validateStudioTarget(repo: string, tag: string): string {
  try { return validateGithubReleaseTarget(repo, tag, 'superagent-studio') } catch (error) {
    throw new Error(`Studio${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function downloadStudioRelease(repo: string, tag: string, proxy?: string) {
  validateStudioTarget(repo, tag)
  return downloadGithubRelease(repo, tag, STUDIO_RELEASE_ASSET_PREFIX, proxy, undefined, undefined, 'superagent-studio')
}
