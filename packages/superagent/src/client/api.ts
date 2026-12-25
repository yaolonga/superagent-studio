/** Same-origin client and polling hook for the orchestrator management API. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Api, ApiRequest, ApiResponse } from '../app/api.ts'
import { USER_ERRORS, type UserErrorCode } from '@superagent-studio/core/errors'
import type { TicketStage } from '@superagent-studio/core/stage'
import type { SetupProblem } from '../setup.ts'

/** Host rejection identified by a structured user error code and interpolation values. */
export interface UserFailure { code: UserErrorCode; values: Record<string, string> }
/**
 * Represents a failed management API request with a localized message and structured diagnostic details.
 * Thrown by API callers and inspected by UI views and draft state to distinguish validation issues, missing records,
 * and unreachable hosts (`details.unreachable` is set when `dsh-superagent` did not answer at all, such as during a restart,
 * in which case a 404 does not mean a record is missing).
 */
export class ApiError extends Error {
  constructor(message: string, readonly status: number,
    readonly details: { issues?: { path: string; message: string }[]; setup?: SetupProblem; user?: UserFailure; executionCode?: string; unreachable?: boolean } = {}) {
    super(message)
  }
  get issues() { return this.details.issues ?? [] }
  get executionDenied() { return this.status === 403 && !!this.details.executionCode }
  /** True when the host confirmed the record does not exist, rather than being unreachable. */
  get missing() { return this.status === 404 && !this.details.unreachable }
}
export interface ApiMessages {
  offline: string; notRunning: string; serverError: (status: number) => string; requestFailed: (status: number) => string
  setup: (problem: SetupProblem) => string
  user: (failure: UserFailure) => string
}
const isUserError = (code: unknown): code is UserErrorCode => typeof code === 'string' && Object.hasOwn(USER_ERRORS, code)

/** Calls one management endpoint; the `x-orchestrator-request` header marks the request as originating from this page. */
async function api<T>(messages: ApiMessages, path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response
  const json = body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  try {
    response = await fetch(`/orchestrator/api/${path}`, { method, ...json, ...(signal ? { signal } : {}), headers: { 'x-orchestrator-request': '1', ...json.headers } })
  } catch {
    throw new ApiError(messages.offline, 0, { unreachable: true })
  }
  const text = await response.text()
  let value: unknown
  try { value = text ? JSON.parse(text) : {} } catch { value = undefined }
  if (!response.ok) {
    const failure = (value ?? {}) as { error?: unknown; issues?: unknown; setup?: SetupProblem; code?: unknown
      executionCode?: unknown; values?: Record<string, string> }
    const issues = Array.isArray(failure.issues) ? failure.issues as { path: string; message: string }[] : []
    const user = isUserError(failure.code) ? { code: failure.code, values: failure.values ?? {} } : undefined
    // dsh-superagent always responds with a body; an empty 404 comes from the DSH web server when dsh-superagent routes are unmounted during startup or restart.
    const { status } = response
    const message = failure.setup ? messages.setup(failure.setup) : user ? messages.user(user)
      : typeof failure.error === 'string' ? failure.error : !text && status === 404 ? messages.notRunning
      : status >= 500 ? messages.serverError(status) : messages.requestFailed(status)
    throw new ApiError(message, status, { issues, ...failure.setup ? { setup: failure.setup } : {}, ...user ? { user } : {},
      ...typeof failure.executionCode === 'string' ? { executionCode: failure.executionCode } : {},
      ...text ? {} : { unreachable: true } })
  }
  return value as T
}

const HIDDEN_FACTOR = 6
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)
/**
 * Poll an endpoint while mounted, backing off when the document is hidden.
 * Preserves the last successful value across dependency changes and transient errors, skips updates for unchanged responses,
 * and aborts superseded subscriptions. A null interval stops polling after success, not after a transient failure.
 */
export function usePoll<T>(load: (signal: AbortSignal) => Promise<T>, deps: readonly unknown[], intervalMs: number | null = 5000) {
  const [state, setState] = useState<{ data?: T; error?: Error }>({})
  const loader = useRef(load)
  loader.current = load
  const refresh = useRef<() => Promise<void>>(async () => {})
  const invalidate = useRef<() => void>(() => {})
  useEffect(() => {
    let controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const inactive = () => document.body?.hasAttribute('data-studio-inactive')
    // Serialize manual reloads after mutations; coalesce notifications while a request is pending.
    let queue = Promise.resolve()
    let queued = false
    const once = async (signal: AbortSignal) => {
      if (signal.aborted) return
      queued = false
      if (inactive()) return
      clearTimeout(timer)
      try {
        const value = await loader.current(signal)
        if (signal.aborted) return
        setState(previous => same(previous.data, value) ? previous.error ? { data: previous.data as T } : previous : { data: value })
        if (intervalMs === null) return
      } catch (failure) {
        if (signal.aborted) return
        // Retrying cannot establish missing ownership. Recheck on manual reload or when the tab becomes visible again.
        if (failure instanceof ApiError && failure.executionDenied) {
          setState({ error: failure })
          return
        }
        setState(previous => ({ ...previous, error: failure instanceof Error ? failure : new Error(String(failure)) }))
      }
      if (!queued && !inactive()) timer = setTimeout(run, (intervalMs ?? 5000) * (document.hidden ? HIDDEN_FACTOR : 1))
    }
    const run = () => {
      if (queued || controller.signal.aborted || inactive()) return queue
      queued = true
      const { signal } = controller
      return queue = queue.then(() => once(signal))
    }
    const cancel = () => {
      clearTimeout(timer)
      controller.abort()
      controller = new AbortController()
      queued = false
      queue = Promise.resolve()
    }
    const shown = () => {
      if (inactive()) cancel()
      else if (!document.hidden) void run()
    }
    invalidate.current = cancel
    refresh.current = run
    if (!inactive()) void run()
    document.addEventListener('visibilitychange', shown)
    document.addEventListener('studio-visibility', shown)
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', shown)
      document.removeEventListener('studio-visibility', shown)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, intervalMs])
  const reload = useCallback(() => refresh.current(), [])
  // An ownership denial on another page revokes the entire view, including any in-flight refresh.
  const revoke = useCallback((error: ApiError) => {
    invalidate.current()
    setState({ error })
  }, [])
  return { data: state.data, error: state.error, reload, revoke }
}

export const DECISION_FILTERS = ['work', 'stop', 'ignore', 'unavailable', 'all'] as const
export type DecisionFilter = typeof DECISION_FILTERS[number]
export const DECISION_KINDS: Readonly<Record<DecisionFilter, string>> = { work: 'accept,reopen', stop: 'stop', ignore: 'ignore',
  unavailable: 'unavailable', all: '' }

type ClientRequest<K extends keyof Api> = ApiRequest<K> & { signal?: AbortSignal }
export type Call = <K extends keyof Api>(route: K, ...request: {} extends ApiRequest<K> ? [request?: ClientRequest<K>] : [request: ClientRequest<K>])
  => Promise<ApiResponse<K>>
/** Build a typed route caller that resolves localized error messages on each request. */
export function caller(messages: () => ApiMessages): Call {
  return (route, ...[request]) => {
    const [method, pattern] = route.split(' ') as [string, string]
    const values = (request ?? {}) as Record<string, unknown> & { query?: Record<string, unknown>; body?: unknown }
    const path = pattern.replace(/:(\w+)/g, (_match, name: string) => encodeURIComponent(String(values[name])))
    const query = Object.entries(values.query ?? {}).filter(([, value]) => value !== undefined && value !== '')
      .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`).join('&')
    return api(messages(), query ? `${path}?${query}` : path, method, values.body, request?.signal)
  }
}

export type StateView = ApiResponse<'GET state'>
export type SetupView = StateView['setup']
export type SettingsView = ApiResponse<'GET settings'>
export type Settings = { [B in keyof SettingsView['blocks']]: SettingsView['blocks'][B]['value'] }
export type SourceView = SettingsView['sources'][number]
export type SourceStatusRow = ApiResponse<'GET sources'>[number]
export type TicketRow = ApiResponse<'GET tickets'>['items'][number]
export type TicketPageView = ApiResponse<'GET tickets/:id'>
export type ThreadRow = ApiResponse<'GET threads'>['items'][number]
export type ThreadPageView = ApiResponse<'GET threads/:key'>
export type TriggerRow = ThreadPageView['timeline'][number]
export type DecisionRow = ApiResponse<'GET decisions'>['items'][number]
export type Problem = ApiResponse<'GET overview'>['problems'][number]
export type WatchdogIncident = ApiResponse<'GET overview'>['watchdogIncidents'][number]
export type DroppedReply = SourceStatusRow['dropped'][number]
export type SearchView = ApiResponse<'GET search'>
export type TicketSummary = SearchView['tickets'][number]
export type { TicketStage }
export type HistoryView = ApiResponse<'GET policy/history'>
export type PromptsView = ApiResponse<'GET prompts'>
export type PromptConfig = PromptsView['defaults']
export type ThreadFacts = TicketRow['threads'][number]
export type Actor = TriggerRow['actor']
export type WorkspacesView = ApiResponse<'GET workspaces'>
export type WorkspaceItem = WorkspacesView['items'][number]
export type WorkspaceSessionItem = WorkspaceItem['sessions'][number]
export type WorkspaceCategory = WorkspacesView['categories'][number]
export type TranscriptEntry = ApiResponse<'GET tickets/:id/transcript'>['entries'][number]
