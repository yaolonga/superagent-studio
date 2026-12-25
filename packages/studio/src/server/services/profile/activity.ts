import { eventLabels, personActions, type PersonAction, type ProjectActivity, type ProjectEvent } from '../../../shared/project-activity.js'
import { management, readOverlay, type ManagementClient } from '../../infra/dsh-client.js'

function count(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid counter')
  return value
}

function record(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid project data')
  return value as Record<string, unknown>
}

/** A missing or invalid response is not a healthy project with zero work. */
export function projectActivity(input: unknown): ProjectActivity {
  const data = record(input)
  const flow = record(data.flow)
  const executor = record(data.executor)
  if (!Array.isArray(data.person) || !Array.isArray(data.problems)) throw new Error('Missing activity')
  const person = data.person.map((item) => {
    const { id, title, action, updatedAt } = record(item)
    if (typeof id !== 'string' || !id || typeof title !== 'string' || typeof action !== 'string' || !Object.hasOwn(personActions, action)) {
      throw new Error('Invalid work item')
    }
    return { id, title: title.slice(0, 240), action: action as PersonAction,
      ...(typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt)) ? { updatedAt } : {}) }
  })
  const problems = data.problems.map((value) => {
    const { kind } = record(value)
    return typeof kind === 'string' && /^[a-z-]{1,40}$/.test(kind) ? kind : 'unknown'
  })
  return {
    flow: { received: count(flow.received), triggers: count(flow.triggers), judged: count(flow.judged),
      accepted: count(flow.accepted), evaluating: count(flow.evaluating), dropped: count(flow.dropped) },
    executor: { running: count(executor.running), queued: count(executor.queued), maxWorkers: count(executor.maxWorkers) },
    person, problems,
    incidents: Array.isArray(data.watchdogIncidents) ? data.watchdogIncidents.length : 0,
    diagnoses: Array.isArray(data.diagnoses) ? data.diagnoses.length : 0,
  }
}

function projectEvents(input: unknown): ProjectEvent[] {
  const { events } = record(input)
  if (!Array.isArray(events)) throw new Error('Missing events')
  return events.slice(0, 48).flatMap(value => {
    const { kind, at, ticketId } = record(value)
    if (typeof kind !== 'string' || !Object.hasOwn(eventLabels, kind) || typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return []
    return [{ kind: kind as ProjectEvent['kind'], at: new Date(at).toISOString(),
      ...(typeof ticketId === 'string' && ticketId && ticketId.length <= 1024 ? { ticketId } : {}) }]
  })
}

const pending = new Map<string, { client: ManagementClient; result: Promise<unknown> }>()

/** Reuse only an in-flight GET after each caller has independently resolved its DSH session. */
function readShared(name: string, port: number, path: string, client: ManagementClient) {
  if (!client.cookie || !client.token) return client.get(path)
  const key = JSON.stringify([name, port, path])
  const current = pending.get(key)
  if (current && current.client.base === client.base && current.client.token === client.token &&
      current.client.cookie === client.cookie) return current.result
  const result = client.get(path).finally(() => {
    if (pending.get(key)?.result === result) pending.delete(key)
  })
  pending.set(key, { client, result })
  return result
}

async function readView<T>(name: string, path: string, project: (input: unknown) => T): Promise<T | undefined> {
  try {
    const { port } = readOverlay(name)
    if (!port) return
    const client = await management(port)
    if (client) return project(await readShared(name, port, path, client))
  } catch { /* Never relay raw project errors or login data to the dashboard. */ }
}

export const readProjectActivity = (name: string) => readView(name, 'overview', projectActivity)
export const readProjectEvents = (name: string) => readView(name, 'execution/monitor', projectEvents)
