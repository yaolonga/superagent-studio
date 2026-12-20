export interface StudioCliArguments {
  command: 'start' | 'update' | 'version' | 'help'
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

const commands = new Set(['start', 'update', 'version', 'help'])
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
    if (Object.hasOwn(valueFlags, argument)) {
      const key: ValueKey = valueFlags[argument as keyof typeof valueFlags]
      const value = takeValue(index)
      if (key === 'tag') setTarget(key, value, argument)
      else {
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
    throw new Error(`多余的位置参数：${argument}`)
  }

  const updateOptions = ['source', 'target', 'repo', 'registry'].some((key) => seen.has(key))
  if (parsed.command !== 'update' && updateOptions) throw new Error('更新参数只能用于 update 命令')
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
