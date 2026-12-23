import { cliTitle } from '@superagent-studio/agent-host/providers/shared/cli-presentation'
import type { WorkspaceSessionItem } from '../api.ts'
import { valueLabel } from '../text.ts'
import type { usePanel } from '../provider.tsx'

type T = ReturnType<typeof usePanel>['t']

export function executorLabel(t: T, executor: { kind: string; providerId: string; placement: string }): string {
  if (executor.kind === 'embedded-dsh') return t('driverDsh')
  return t('workspaceExecutorOther', {
    provider: cliTitle(executor.providerId),
    placement: valueLabel(t, 'placement', executor.placement),
  })
}

export function sessionDisplayName(t: T, session: WorkspaceSessionItem): string {
  if (session.kind === 'dsh-session') return t('workspaceDshSession')
  return t('workspaceAttemptSession', { number: session.attemptNumber })
}

export function sessionStateLabel(t: T, state: string): string {
  const key = `workspaceSessionState.${state}` as Parameters<T>[0]
  const translated = t(key)
  return translated === key ? state : translated
}

export function sessionTone(state: string): 'info' | 'neutral' | 'danger' | 'success' {
  if (state === 'running' || state === 'starting') return 'info'
  return 'neutral'
}
