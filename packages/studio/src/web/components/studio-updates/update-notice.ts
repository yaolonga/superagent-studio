import type { GitHubReleaseInfo, UpdateTargetState } from '@shared/types'
import type { StudioUpdateJob, StudioUpdateStatus } from '@shared/updates/studio'
import { normalizeStudioVersion } from '../../studio-version'

export type StudioUpdateNoticeState = {
  currentVersion: string
  version: string
} & (
  | { kind: 'release'; release: GitHubReleaseInfo }
  | { kind: 'pending'; job: StudioUpdateJob }
  | { kind: 'restore-needed'; job: StudioUpdateJob }
)

function isNewerStableVersion(target: string, current: string): boolean {
  const next = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(normalizeStudioVersion(target))
  const previous = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/.exec(normalizeStudioVersion(current))
  if (!next || !previous) return false
  for (let part = 1; part <= 3; part++) {
    const difference = BigInt(next[part]) - BigInt(previous[part])
    if (difference !== 0n) return difference > 0n
  }
  return Boolean(previous[4])
}

/** 本地状态提供实际运行版本，不能仅凭检测时缓存的 hasUpdate 提示。 */
export function selectStudioUpdateNotice(
  studio: UpdateTargetState | null,
  status: StudioUpdateStatus | null,
): StudioUpdateNoticeState | null {
  if (!status) return null
  const { currentVersion, job } = status
  if (job && ['downloading', 'verifying', 'ready', 'restarting'].includes(job.phase)) {
    return isNewerStableVersion(job.to, currentVersion)
      ? { kind: 'pending', currentVersion, version: job.to, job }
      : null
  }
  if (job?.restoreState === 'partial' && job.restoreProfiles?.length) {
    return { kind: 'restore-needed', currentVersion, version: job.to, job }
  }
  const release = studio?.latest
  if (!release || studio.error || release.prerelease) return null
  if (!isNewerStableVersion(release.tag, currentVersion)) return null
  return { kind: 'release', currentVersion, version: release.tag, release }
}
