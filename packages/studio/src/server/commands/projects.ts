import { createStudioHttpClient, resolveStudioClientConfig, StudioClientError } from '../client/studio-client.js'
import { overview, removeProfile, serviceAction } from '../services/profile.js'

type ProjectCommandOptions = {
  projectAction: 'list' | 'status' | 'start' | 'stop' | 'restart' | 'delete' | 'tickets' | 'threads' | 'logs'
  projectName?: string
  state?: string
  filter?: string
  limit?: string
  lines?: string
  file?: string
  url?: string
  token?: string
  host?: string
  port?: string
  all?: boolean
  json?: boolean
  yes?: boolean
}

type ProjectView = Awaited<ReturnType<typeof overview>>['profiles'][number]

function projectView(profile: ProjectView) {
  return {
    projectId: profile.name,
    alias: profile.alias,
    serviceState: profile.health?.state ?? 'unknown',
    desiredState: profile.desired ?? null,
    port: profile.port ?? null,
    repository: profile.repository?.repo ?? null,
    branch: profile.branch ?? null,
    lastError: profile.health?.detail ?? null,
  }
}

function printProjects(projects: ProjectView[], json: boolean): void {
  const values = projects.map(projectView)
  if (json) {
    process.stdout.write(JSON.stringify(values, null, 2) + '\n')
    return
  }
  if (!values.length) {
    process.stdout.write('暂无项目。\n')
    return
  }
  process.stdout.write('PROJECT                     STATE      DESIRED    PORT     REPOSITORY\n')
  for (const project of values) {
    const id = project.projectId.padEnd(27)
    const state = String(project.serviceState).padEnd(10)
    const desired = String(project.desiredState ?? '-').padEnd(10)
    const port = String(project.port ?? '-').padEnd(8)
    process.stdout.write(id + state + desired + port + (project.repository ?? '-') + '\n')
  }
}

async function readProjects(): Promise<ProjectView[]> {
  return (await overview()).profiles
}

function selectProjects(projects: ProjectView[], options: ProjectCommandOptions): ProjectView[] {
  if (options.all) return projects
  if (!options.projectName) return projects
  const project = projects.find((item) => item.name === options.projectName)
  if (!project) throw new Error('项目不存在：' + options.projectName)
  return [project]
}

export async function runProjectCommand(options: ProjectCommandOptions): Promise<number> {
  if (['restart', 'tickets', 'threads', 'logs'].includes(options.projectAction)) {
    if (!options.projectName) throw new Error(`project ${options.projectAction} 需要项目名`)
    try {
      const client = createStudioHttpClient(resolveStudioClientConfig({
        url: options.url,
        token: options.token,
        host: options.host,
        port: options.port,
      }))
      if (options.projectAction === 'restart') {
        const result = await client.projectAction(options.projectName, 'restart')
        if (options.json) {
          process.stdout.write(JSON.stringify(result, null, 2) + '\n')
          return result?.ok && result?.verified !== false ? 0 : 1
        }
        if (!result?.ok || result?.verified === false) {
          process.stderr.write(`${options.projectName}: ${result?.error || '重启未确认完成'}\n`)
          return 1
        }
        process.stdout.write(`项目 ${options.projectName} 已重启\n`)
        return 0
      }
      if (options.projectAction === 'tickets') {
        const limit = Number(options.limit || 20) || 20
        const data = await client.projectTickets(options.projectName, options.state ?? 'open', limit)
        process.stdout.write(JSON.stringify(data, null, 2) + '\n')
        return 0
      }
      if (options.projectAction === 'threads') {
        const limit = Number(options.limit || 20) || 20
        const data = await client.projectThreads(options.projectName, options.filter ?? 'subscribed', limit)
        process.stdout.write(JSON.stringify(data, null, 2) + '\n')
        return 0
      }
      const lines = Number(options.lines || 200) || 200
      const data = await client.projectLogs(options.projectName, lines, options.file)
      if (options.json) {
        process.stdout.write(JSON.stringify(data, null, 2) + '\n')
        return 0
      }
      if (data?.file) process.stdout.write(`# ${data.file}\n`)
      process.stdout.write(`${data?.tail ?? '（没有日志）'}\n`)
      return 0
    } catch (error) {
      if (error instanceof StudioClientError) {
        process.stderr.write(`${error.message}\n`)
        return error.exitCode
      }
      throw error
    }
  }

  const projects = await readProjects()
  if (options.projectAction === 'list' || options.projectAction === 'status') {
    const selected = selectProjects(projects, options)
    printProjects(selected, Boolean(options.json))
    return 0
  }

  const selected = selectProjects(projects, options)
  if (!selected.length) {
    if (options.projectAction === 'stop' && options.all) {
      process.stdout.write('当前没有项目需要停止。\n')
      return 0
    }
    throw new Error('没有可操作的项目')
  }
  if (options.projectAction === 'delete') {
    if (!options.yes) throw new Error('删除项目需要显式传入 --yes，并会将数据归档到 _archive')
    for (const project of selected) {
      await removeProfile(project.name, project.name)
      process.stdout.write('项目 ' + project.name + ' 已删除并归档\n')
    }
    return 0
  }

  const failures: string[] = []
  for (const project of selected) {
    try {
      const result = await serviceAction(project.name, options.projectAction, { origin: 'user' })
      if (!result.ok || result.verified === false) failures.push(project.name + ': ' + (result.error || '未确认完成'))
      else process.stdout.write('项目 ' + project.name + ' 已' + (options.projectAction === 'start' ? '启动' : '停止') + '\n')
    } catch (error) {
      failures.push(project.name + ': ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  if (failures.length) {
    process.stderr.write(failures.join('\n') + '\n')
    return 1
  }
  return 0
}

