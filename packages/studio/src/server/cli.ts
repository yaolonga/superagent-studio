#!/usr/bin/env node
/**
 * Unified host entry (Option B):
 *   The HTTP control-plane server and React web UI ALWAYS run directly on the host
 *   machine (Windows, macOS, or Linux). On Windows, DSH runtime commands and files
 *   are transparently bridged to WSL via `RuntimeAdapter`. Even if WSL is not yet
 *   installed, the full React UI boots on the Windows host so users can follow the
 *   guided setup directly in their browser.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { localServerUrl } from '../shared/server-address.js'
import { parseStudioCliArguments } from './cli-args.js'
import { locateStudioPackage, readStudioContext } from './services/updates/studio/context.js'

const HELP = `superagent-studio — SuperAgent Studio 本地 Web 应用

用法:
  superagent-studio [start] [选项]
  superagent-studio status [--json]
  superagent-studio doctor [--project <id>] [--json]
  superagent-studio project <命令> [项目名] [选项]
  superagent-studio dispatch <list|status|send|followup> [选项]
  superagent-studio executor list [--json]
  superagent-studio storage [status|scan] [--json]
  superagent-studio approval list [--json]
  superagent-studio scaffold <list|show|check-tools|preview> [id] [--json]
  superagent-studio token <list|create|revoke> [选项]
  superagent-studio mcp [--scope read|dispatch|ops] [--allow-write] [--url <url>] [--token <tok>]
  superagent-studio shutdown [--scope studio|all]
  superagent-studio update [版本|latest] [更新选项] [启动选项]
  superagent-studio version

命令:
  start                启动 SuperAgent Studio（默认命令）
  status               查看运行中的 Studio、Hub 与项目汇总
  doctor               运行环境体检诊断（可选 --project <id>）
  project list         列出项目
  project status       查看项目状态
  project start <id>   启动项目
  project stop <id>    停止项目
  project restart <id> 重启项目（经运行中 Studio API）
  project tickets <id> 查询项目工单（--state / --limit）
  project threads <id> 查询项目线程（--filter / --limit）
  project logs <id>    查看项目日志尾部（--lines / --file）
  project delete <id>  删除并归档项目（需要 --yes）
  dispatch list        列出任务交接单（--project / --conversation）
  dispatch status <id> 查询单个交接单状态
  dispatch send        向项目派发任务（--project / --title / --text）
  dispatch followup    针对交接单追问（--project / --dispatch / --text）
  executor list        查看 Execution Hub 节点与接入项目
  storage [status|scan]查看或重新扫描主机与远程空间占用
  approval list        列出待人工确认的审批单
  scaffold list|show|check-tools|preview 查看或预检项目开发模板
  token list|create|revoke 管理远程 MCP 分权 Bearer 令牌
  mcp                  启动 stdio MCP 服务（指定 --url 时代理到远程 POST /mcp）
  shutdown             只停止 Studio
  shutdown --scope all 停止所有项目后再停止 Studio
  update               下载并校验正式版本，下次启动时生效
  version              打印已安装 CLI 的版本，不启动运行环境

连接选项（用于 status/doctor/dispatch/executor/storage/approval/token/mcp 等）:
      --url <url>      Studio 地址（默认自动读取 server.json，或 $SUPERAGENT_STUDIO_URL）
      --token <tok>    访问密钥或 MCP 令牌（也可用 $SUPERAGENT_STUDIO_TOKEN）
      --json           以 JSON 格式输出结果

更新选项:
      --source <源>    release（默认，GitHub Release）或 npm
      --version <版本> 指定正式版本，省略则读取 latest
      --tag <标签>     Studio Release 的精确标签（例如 superagent-studio@v0.3.1）
      --repo <仓库>    Release 来源（默认 yaolonga/superagent-studio）
      --registry <url> npm registry（默认 https://registry.npmjs.org）

选项:
  -p, --port <n>       监听端口（默认 3090，也可用 PORT）
      --host <addr>    监听地址（默认 127.0.0.1，也可用 HOST；局域网访问可设 0.0.0.0）
  -r, --root <dir>     Studio 运行根目录（默认 $SUPERAGENT_STUDIO_HOME 或 ~/.superagent-studio）
      --wsl-distro <d> Windows 下指定 WSL 发行版（默认自动检测）
      --open           启动后自动打开系统浏览器
      --print-token    只打印当前 token 和 URL，不启动
  -v, --version        打印已安装 CLI 的版本
  -h, --help           显示这份帮助

监听地址和端口分别按命令行、环境变量、服务器配置、默认值的顺序读取。
网页保存后请停止整个 Studio，再用同一运行根启动，去掉需要取消的覆盖项。

示例:
  superagent-studio start --open
  superagent-studio update
  superagent-studio update --source npm
  superagent-studio update 0.4.0 --source npm
  superagent-studio project list
  superagent-studio project stop my-project
  superagent-studio shutdown --scope all
`

let options: ReturnType<typeof parseStudioCliArguments>
try {
  options = parseStudioCliArguments(process.argv.slice(2))
} catch (error: any) {
  process.stderr.write(`${error.message}\n使用 --help 查看可用命令。\n`)
  process.exit(2)
}
if (options.command === 'help') {
  process.stdout.write(HELP)
  process.exit(0)
}
if (options.command === 'version') {
  const pkg = JSON.parse(readFileSync(join(locateStudioPackage(), 'package.json'), 'utf8'))
  process.stdout.write(`${pkg.version}\n`)
  process.exit(0)
}
// 远程 MCP 代理模式不依赖本地运行根或 WSL，直接透传 stdio JSON-RPC 到远程 POST /mcp。
if (options.command === 'mcp' && (options.url?.trim() || process.env.SUPERAGENT_STUDIO_URL?.trim())) {
  const remoteUrl = (options.url?.trim() || process.env.SUPERAGENT_STUDIO_URL?.trim() || '').replace(/\/+$/, '')
  const remoteToken = options.token?.trim() || process.env.SUPERAGENT_STUDIO_TOKEN?.trim() || ''
  if (!remoteToken) {
    process.stderr.write('远程 MCP 模式需要通过 --token 或 SUPERAGENT_STUDIO_TOKEN 提供 scoped Bearer 令牌。\n')
    process.exit(3)
  }
  const { proxyMcpMessageToRemote, runMcpStdioLoop } = await import('./mcp/protocol.js')
  const mcpUrl = remoteUrl.endsWith('/mcp') ? remoteUrl : `${remoteUrl}/mcp`
  await runMcpStdioLoop((message) => proxyMcpMessageToRemote(message, { mcpUrl, token: remoteToken }))
  process.exit(0)
}

const wslDistroArg = options.wslDistro
const configuredWslDistro = process.env.SUPERAGENT_MANAGER_WSL_DISTRO
const explicitWslDistro = Boolean(wslDistroArg || configuredWslDistro?.trim())
if (explicitWslDistro) process.env.SUPERAGENT_MANAGER_WSL_DISTRO_EXPLICIT = '1'
if (wslDistroArg) process.env.SUPERAGENT_MANAGER_WSL_DISTRO = wslDistroArg
// RuntimeAdapter 在加载时选择发行版；必须先应用 CLI 参数再加载。
const { layout, resolveRuntimeRoot } = await import('./infra/config.js')
const { IS_WIN_HOST, RUNTIME_HOME, WSL_INFO, rtExists, rtReadText, rtWriteText } = await import(
  './infra/runtime.js'
)
const { readServerSettings, resolveServerSettings } = await import('./services/server-settings.js')
if (IS_WIN_HOST && WSL_INFO.available) {
  if (WSL_INFO.distro) process.env.SUPERAGENT_MANAGER_WSL_DISTRO = WSL_INFO.distro
  if (WSL_INFO.user) process.env.SUPERAGENT_MANAGER_WSL_USER = WSL_INFO.user
}

function openBrowser(url: string) {
  try {
    if (process.platform === 'win32')
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref()
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
  } catch {
    /* ignore */
  }
}

const runtime = resolveRuntimeRoot(RUNTIME_HOME, options.root ?? process.env.SUPERAGENT_STUDIO_HOME)
const paths = layout(runtime)
const savedServer = readServerSettings(paths.configDir)
if (savedServer.warning) process.stderr.write(`${savedServer.warning}\n`)
let listener: ReturnType<typeof resolveServerSettings>
try {
  listener = resolveServerSettings(options, { HOST: process.env.HOST, PORT: process.env.PORT }, savedServer.saved)
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`)
  process.exit(2)
}
const { host, port, overrides } = listener
process.env.SUPERAGENT_MANAGER_LISTEN_OVERRIDES = overrides.join(',')
process.env.HOST = host
process.env.PORT = String(port)
process.env.SUPERAGENT_STUDIO_HOME = runtime
const managerContext = readStudioContext({ runtimeRoot: runtime, port, host })

if (
  options.command === 'status' ||
  options.command === 'doctor' ||
  options.command === 'dispatch' ||
  options.command === 'executor' ||
  options.command === 'storage' ||
  options.command === 'approval' ||
  options.command === 'token' ||
  options.command === 'scaffold' ||
  options.command === 'mcp'
) {
  try {
    const { runIntegrationCliCommand } = await import('./commands/integration.js')
    process.exitCode = await runIntegrationCliCommand({
      command: options.command,
      subAction: options.subAction,
      targetId: options.targetId,
      projectId: options.projectId,
      dispatchId: options.dispatchId,
      conversationId: options.conversationId,
      title: options.title,
      text: options.text,
      label: options.label,
      mcpScope: options.mcpScope,
      allowWrite: options.allowWrite,
      all: options.all,
      json: options.json,
      url: options.url,
      token: options.token,
      host: options.host,
      port: options.port,
    })
  } catch (error: any) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
} else if (options.command === 'project' || options.command === 'shutdown') {
  try {
    if (options.command === 'project') {
      const { runProjectCommand } = await import('./commands/projects.js')
      process.exitCode = await runProjectCommand({
        projectAction: options.projectAction!,
        projectName: options.projectName,
        state: options.state,
        filter: options.filter,
        limit: options.limit,
        lines: options.lines,
        file: options.file,
        url: options.url,
        token: options.token,
        host: options.host,
        port: options.port,
        all: options.all,
        json: options.json,
        yes: options.yes,
      })
    } else {
      const { runShutdown } = await import('./commands/shutdown.js')
      process.exitCode = await runShutdown(options.scope!, locateStudioPackage())
    }
  } catch (error: any) {
    process.stderr.write(String(error.message) + '\n')
    process.exitCode = 1
  }
} else if (options.command === 'update') {
  try {
    const { runStudioCliUpdate } = await import('./commands/update.js')
    const { getProxyConfig } = await import('./infra/exec.js')
    await runStudioCliUpdate(options, managerContext, getProxyConfig().effective ?? undefined)
  } catch (error: any) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  }
} else if (process.env.SUPERAGENT_STUDIO_PREFLIGHT === '1' && !options.printToken) {
  try {
    if (!IS_WIN_HOST || WSL_INFO.available) {
      const { hasBundledRuntime, runBundleOperation } = await import('./services/updates/studio/bundle.js')
      if (hasBundledRuntime(managerContext.packageRoot)) {
        let needsSwitch = false
        try {
          runBundleOperation(managerContext, managerContext.packageRoot, undefined, 'check', managerContext.packageRoot)
        } catch {
          needsSwitch = true
        }
        if (needsSwitch) {
          runBundleOperation(managerContext, managerContext.packageRoot, undefined, 'idle', managerContext.packageRoot)
        }
      }
    }
    process.exitCode = 0
  } catch (error: any) {
    process.stderr.write(
      `预检未通过，已保留当前运行中的 Studio：${String(error?.message ?? error)}\n` +
        '提示：当前运行包与源码产物不一致且存在运行中或启用自动恢复的项目；请先停止相关项目再重启，或仅运行 build:web / build 跳过运行包切换。\n',
    )
    process.exitCode = 1
  }
} else {
  if (IS_WIN_HOST) {
    if (WSL_INFO.available) {
      process.stdout.write(`Windows 宿主机模式：已桥接 WSL（${WSL_INFO.distro}），运行根 ${runtime}\n`)
    } else {
      process.stdout.write('Windows 宿主机模式：尚未检测到 WSL2，管理台将以引导模式启动\n')
    }
  }

  // Resolve or persist the auth token (in runtime root if available, otherwise host fallback).
  const explicitEnvToken = Boolean(process.env.PM_TOKEN)
  let token = process.env.PM_TOKEN || ''
  if (!token) {
    if (!IS_WIN_HOST || WSL_INFO.available) {
      try {
        if (rtExists(paths.tokenFile)) token = rtReadText(paths.tokenFile).trim()
      } catch {
        token = ''
      }
      if (!token) {
        token = randomBytes(18).toString('base64url')
        try {
          rtWriteText(paths.tokenFile, `${token}\n`, 0o600)
        } catch {
          /* runtime root not initialised yet; keep ephemeral token */
        }
      }
    } else {
      const hostFallbackDir = join(homedir(), '.superagent-studio')
      const hostTokenFile = join(hostFallbackDir, 'token')
      try {
        if (existsSync(hostTokenFile)) token = readFileSync(hostTokenFile, 'utf8').trim()
      } catch {
        token = ''
      }
      if (!token) {
        token = randomBytes(18).toString('base64url')
        try {
          mkdirSync(hostFallbackDir, { recursive: true })
          writeFileSync(hostTokenFile, `${token}\n`)
        } catch {
          /* ignore */
        }
      }
    }
  }

  const url = `${localServerUrl(listener)}/?token=${encodeURIComponent(token)}`
  if (options.printToken) {
    process.stdout.write(`${url}\n`)
    process.exit(0)
  }

  process.env.PM_TOKEN = token
  process.env.SUPERAGENT_MANAGER_TOKEN_OVERRIDE = explicitEnvToken ? '1' : '0'
  if (options.open) openBrowser(url)
  const { runManagerSupervisor } = await import('./services/updates/studio/supervisor.js')
  process.exitCode = await runManagerSupervisor(managerContext)
}
