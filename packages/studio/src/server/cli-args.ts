export interface StudioCliArguments {
  command: 'start' | 'update' | 'version' | 'help' | 'project' | 'shutdown'
  projectAction?: 'list' | 'status' | 'start' | 'stop' | 'delete'
  projectName?: string
  all?: boolean
  json?: boolean
  yes?: boolean
  scope?: 'studio' | 'all'
  port?: string
  host?: string
  root?: string
  wslDistro?: string
  open: boolean
  printToken: boolean
  source: 'release' | 'npm'
  tag?: string
  version?: string
  repo?: string
  registry?: string
}

const commands = new Set(['start', 'update', 'version', 'help', 'project', 'shutdown'])
const valueFlags = {
  '-p': 'port',
  '--port': 'port',
  '--host': 'host',
  '-r': 'root',
  '--root': 'root',
  '--wsl-distro': 'wslDistro',
  '--tag': 'tag',
  '--repo': 'repo',
  '--registry': 'registry',
  '--scope': 'scope',
} as const
type ValueKey = (typeof valueFlags)[keyof typeof valueFlags]
const stableVersion = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export function parseStudioCliArguments(argv: string[]): StudioCliArguments {
  const parsed: StudioCliArguments = { command: 'start', source: 'release', open: false, printToken: false }
  const seen = new Set<string>()
  let explicitCommand = false
  let help = false
  let version = false

  function mark(key: string, label: string) {
    if (seen.has(key)) throw new Error(`参数重复：${label}`)
    seen.add(key)
  }

  function takeValue(index: number): string {
    const value = argv[index + 1]
    if (!value || !value.trim() || value.startsWith('-')) throw new Error(`参数缺少值：${argv[index]}`)
    return value
  }

  function setTarget(key: 'tag' | 'version', value: string, label: string) {
    mark('target', label)
    if (
      value !== 'latest' &&
      !stableVersion.test(value) &&
      !(key === 'tag' && /^superagent-studio@v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(value))
    )
      throw new Error(`版本格式不合法：${value}；请使用正式版本或 latest`)
    parsed[key] = value
  }

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    // pnpm preserves the separator before options for both the default and explicit start command.
    if (argument === '--' && (index === 0 || (index === 1 && argv[0] === 'start'))) {
      explicitCommand = true
      continue
    }
    if (argument === '-h' || argument === '--help') {
      mark('help', '--help')
      help = true
      continue
    }
    if (argument === '-v' || argument === '--version') {
      if (parsed.command === 'update' && argument === '--version') {
        setTarget('version', takeValue(index), argument)
        index += 1
      } else {
        mark('version', '--version')
        version = true
      }
      continue
    }
    if (argument === '--source') {
      mark('source', argument)
      const source = takeValue(index)
      if (source !== 'release' && source !== 'npm') throw new Error('更新来源只能是 release 或 npm')
      parsed.source = source
      index += 1
      continue
    }
    if (argument === '--open' || argument === '--print-token') {
      const key = argument === '--open' ? 'open' : 'printToken'
      mark(key, argument)
      parsed[key] = true
      continue
    }
    if (argument === '--all' || argument === '--json' || argument === '--yes') {
      const key = argument.slice(2) as 'all' | 'json' | 'yes'
      mark(key, argument)
      parsed[key] = true
      continue
    }
    if (Object.hasOwn(valueFlags, argument)) {
      const key: ValueKey = valueFlags[argument as keyof typeof valueFlags]
      const value = takeValue(index)
      if (key === 'tag') setTarget(key, value, argument)
      else if (key === 'scope') {
        if (value !== 'studio' && value !== 'all') throw new Error('--scope 只能是 studio 或 all')
        mark(key, argument)
        parsed.scope = value
      } else {
        mark(key, argument)
        parsed[key] = value
      }
      index += 1
      continue
    }
    if (argument.startsWith('-')) throw new Error(`未知参数：${argument}`)
    if (!explicitCommand && !version) {
      if (!commands.has(argument)) throw new Error(`未知命令：${argument}`)
      parsed.command = argument as StudioCliArguments['command']
      explicitCommand = true
      continue
    }
    if (parsed.command === 'update' && !commands.has(argument)) {
      setTarget('version', argument, argument)
      continue
    }
    if (parsed.command === 'project') {
      if (!parsed.projectAction) {
        if (!['list', 'status', 'start', 'stop', 'delete'].includes(argument))
          throw new Error('未知项目命令：' + argument)
        parsed.projectAction = argument as StudioCliArguments['projectAction']
      } else if (!parsed.projectName) {
        parsed.projectName = argument
      } else throw new Error('多余的位置参数：' + argument)
      continue
    }
    if (parsed.command === 'shutdown') throw new Error('shutdown 不接受位置参数：' + argument)
    throw new Error('多余的位置参数：' + argument)
  }

  const updateOptions = ['source', 'target', 'repo', 'registry'].some((key) => seen.has(key))
  if (parsed.command !== 'update' && updateOptions) throw new Error('更新参数只能用于 update 命令')
  if (parsed.command === 'project') {
    if (!parsed.projectAction) throw new Error('project 缺少子命令：list、status、start、stop 或 delete')
    if (parsed.projectAction === 'list' && parsed.projectName) throw new Error('project list 不接受项目名')
    if (parsed.scope) throw new Error('--scope 只用于 shutdown 命令')
    if (parsed.projectAction === 'delete' && parsed.all) throw new Error('project delete 不能与 --all 同时使用')
    if (parsed.json && !['list', 'status'].includes(parsed.projectAction))
      throw new Error('--json 只用于 project list 或 project status')
    if (parsed.projectAction !== 'list' && parsed.projectAction !== 'status' && !parsed.projectName && !parsed.all)
      throw new Error('project ' + parsed.projectAction + ' 需要项目名或 --all')
    if (parsed.all && !['stop', 'status'].includes(parsed.projectAction))
      throw new Error('project ' + parsed.projectAction + ' 不支持 --all')
    if (parsed.yes && parsed.projectAction !== 'delete') throw new Error('--yes 只用于 project delete')
  }
  if (parsed.command === 'shutdown') {
    if (parsed.scope === undefined) parsed.scope = parsed.all ? 'all' : 'studio'
    if (parsed.all && parsed.scope !== 'all') throw new Error('--all 只能与 --scope all 一起使用')
    if (parsed.json || parsed.yes) throw new Error('shutdown 不支持 --json 或 --yes')
  }
  if (parsed.command === 'update') {
    if (parsed.open || parsed.printToken || version)
      throw new Error('update 不能与 --open、--print-token 或 -v 混用')
    if (parsed.source === 'npm' && (parsed.repo || parsed.tag))
      throw new Error('npm 更新请使用 --version；不能使用 --repo 或 --tag')
    if (parsed.source === 'release' && parsed.registry) throw new Error('--registry 只能用于 npm 更新')
  }
  if (parsed.command === 'version' || version) {
    if (seen.size > (version ? 1 : 0)) throw new Error('version 不能与运行或更新参数混用')
    parsed.command = 'version'
  }
  if (help || parsed.command === 'help') parsed.command = 'help'
  return parsed
}
