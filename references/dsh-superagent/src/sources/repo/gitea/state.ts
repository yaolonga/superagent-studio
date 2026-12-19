/** Gitea 持久游标的唯一命名入口，供轮询和旧数据库迁移共同使用。 */
import { family } from '../../../kv.ts'

export interface NotificationRetry { since: string; failedAt: string; attempts: number }
export interface StreamState { since: string; started: Record<string, string> }

export const giteaState = {
  since: family<string, [scope: string]>('gitea-since:'),
  retries: family<Record<string, NotificationRetry>, [scope: string]>('gitea-notification-retries:'),
  threadCursor: family<string, [scope: string]>('gitea-thread-cursor:'),
  stream: family<StreamState, [scope: string, stream: string]>('gitea-stream:'),
  branchCi: family<{ branch?: string; failures?: string[]; revision: number }, [scope: string]>('gitea-branch-ci:'),
}
