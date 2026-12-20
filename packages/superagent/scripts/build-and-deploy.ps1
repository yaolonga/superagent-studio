[CmdletBinding()]
param(
  [switch]$CheckOnly,
  [switch]$ForceInstall,
  [switch]$RestartProfile,
  [switch]$EnableProfileListener,
  [switch]$SkipProxy,
  [ValidateSet('Ensure', 'Status', 'Stop')][string]$ProxyAction,
  [switch]$SkipWindowsAgentHostRestart,
  [switch]$SkipServer63Deploy,
  [switch]$DeployServer63,
  [switch]$AgentHostOnly,
  [string]$CredentialsFile = $env:SUPERAGENT_CREDENTIALS_FILE,
  [string]$AgentHostConfig,
  [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$')][string]$TargetProfile = 'tle'
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$repo = (& git -C $PSScriptRoot rev-parse --show-toplevel)
if ($LASTEXITCODE -ne 0 -or !$repo) { throw '无法定位 superagent-studio monorepo 根目录' }
$repo = $repo.Trim()
if (-not (Test-Path -LiteralPath (Join-Path $repo 'pnpm-workspace.yaml') -PathType Leaf)) { throw '脚本必须位于 superagent-studio monorepo 中' }
$superagentPackage = Join-Path $repo 'packages\superagent'
$agentHostPackage = Join-Path $repo 'packages\agent-host'
if ([string]::IsNullOrWhiteSpace($AgentHostConfig)) { $AgentHostConfig = Join-Path $repo 'agent-host.config.json' }
$repoDrive = $repo.Substring(0, 1).ToLowerInvariant()
$repoWsl = "/mnt/$repoDrive" + $repo.Substring(2).Replace('\', '/')
$wslDistro = 'Ubuntu-22.04'
$wslUser = 'yaolong'
$wslRoot = "/home/$wslUser/.superagent-studio"
$manager = "\\wsl.localhost\$wslDistro" + $wslRoot.Replace('/', '\')
$remoteRuntime = Join-Path $manager 'bundles\dsh-superagent'
$agentHostBundle = Join-Path $remoteRuntime 'agent-host'
$targetProfile = $TargetProfile
$server63 = '10.1.30.63'
$listenHost = '10.1.102.48'
$listenPort = 19830
$node = (Get-Command node.exe).Source

function Invoke-ProfileProxy([string]$Action) {
  & $node (Join-Path $PSScriptRoot 'profile-proxy.mjs') $Action.ToLowerInvariant() $listenHost $server63 $listenPort $wslDistro $wslUser $targetProfile
  if ($LASTEXITCODE -eq 2) {
    if ($DeployServer63 -or $EnableProfileListener) { throw '货车 Profile 直连监听未就绪，已停止后续部署' }
    Write-Warning "代理正在等待 $targetProfile 的鉴权监听。可用 -ProxyAction Ensure -EnableProfileListener 热启用。"
  } elseif ($LASTEXITCODE -ne 0) { throw "代理操作未完成 ($Action)" }
}

function Invoke-LocalRuntime([string]$Action) {
  & $node (Join-Path $PSScriptRoot 'local-runtime.mjs') $Action $manager $targetProfile $listenPort $wslDistro $wslUser
  if ($LASTEXITCODE -ne 0) { throw "本地运行检查未通过 ($Action)" }
}

if ($ProxyAction) {
  if ($DeployServer63 -or $SkipProxy -or $RestartProfile -or $CheckOnly -or $ForceInstall) { throw '-ProxyAction 仅独立管理代理，不能同时构建或部署' }
  if ($EnableProfileListener) {
    if ($ProxyAction -ne 'Ensure') { throw '启用 Profile 监听需选择 -ProxyAction Ensure' }
    Invoke-LocalRuntime 'enable-listener'
  }
  Invoke-ProfileProxy $ProxyAction
  return
}
if ($DeployServer63 -and ($SkipServer63Deploy -or $SkipProxy)) { throw '部署 63 不能同时跳过 63 或代理' }
if ($AgentHostOnly -and (-not $DeployServer63 -or $RestartProfile -or $EnableProfileListener)) { throw '-AgentHostOnly 仅用于部署 63 AgentHost，不能重启或更改 Profile' }
if ($CheckOnly -and ($DeployServer63 -or $RestartProfile -or $ForceInstall -or $EnableProfileListener)) { throw '-CheckOnly 仅验证构建' }
if ($EnableProfileListener -and $SkipProxy) { throw '启用鉴权监听时请保留代理检测' }
if ($RestartProfile) { Invoke-LocalRuntime 'check-idle' }

$mode = if ($CheckOnly) { 'check' } elseif ($ForceInstall) { 'force' } else { 'normal' }
if ($AgentHostOnly) {
  Write-Host '[1/2] 在 WSL 独立目录只构建 AgentHost'
  & wsl.exe -d $wslDistro --user $wslUser --exec /bin/bash "$repoWsl/packages/agent-host/scripts/build-agent-host-wsl.sh" $repoWsl $wslRoot $mode
} else {
  Write-Host '[1/6] 在 WSL 独立目录构建插件，复用匹配的已安装依赖'
  & wsl.exe -d $wslDistro --user $wslUser --exec /bin/bash "$repoWsl/packages/superagent/scripts/build-wsl.sh" $repoWsl $wslRoot $mode
}
if ($LASTEXITCODE -ne 0) { throw "WSL 构建失败，退出码 $LASTEXITCODE" }
if ($CheckOnly) { return }

if ($AgentHostOnly) {
  Write-Host '[2/2] 检查 AgentHost-only 构建产物'
  $agentHostLib = Join-Path $agentHostBundle 'lib'
  foreach ($name in @('cli.js', 'agent-host.js')) {
    if (-not (Test-Path -LiteralPath (Join-Path $agentHostLib $name) -PathType Leaf)) { throw "WSL 构建缺少 AgentHost 产物 $name" }
  }
  if (-not (Test-Path -LiteralPath (Join-Path $agentHostBundle 'package.json') -PathType Leaf)) { throw 'WSL 构建缺少 AgentHost package.json' }
} else {
Write-Host '[2/6] 将 WSL 构建产物同步回工作区'
$localLib = Join-Path $superagentPackage 'lib'
if (-not (Test-Path -LiteralPath $localLib)) { New-Item -ItemType Directory -Path $localLib | Out-Null }
$destination = Get-Item -LiteralPath $localLib -Force
if (-not $destination.PSIsContainer -or $destination.FullName -ne $localLib -or ($destination.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw '工作区 lib 不是预期的生成目录' }
$sourceLib = Join-Path $remoteRuntime 'lib'
foreach ($name in @('index.js', 'client.js', 'github-watch.js', 'feishu-watch.js', 'dingtalk-watch.js')) {
  if (-not (Test-Path -LiteralPath (Join-Path $sourceLib $name) -PathType Leaf)) { throw "WSL 构建缺少 SuperAgent 产物 $name" }
}
$agentHostLib = Join-Path $agentHostBundle 'lib'
foreach ($name in @('cli.js', 'agent-host.js')) {
  if (-not (Test-Path -LiteralPath (Join-Path $agentHostLib $name) -PathType Leaf)) { throw "WSL 构建缺少 AgentHost 产物 $name" }
}
if (-not (Test-Path -LiteralPath (Join-Path $agentHostBundle 'package.json') -PathType Leaf)) { throw 'WSL 构建缺少 AgentHost package.json' }
& robocopy.exe $sourceLib $localLib /MIR /XJ /R:2 /W:1 /NFL /NDL /NJH /NJS /NP
if ($LASTEXITCODE -ge 8) { throw "从 WSL 同步构建产物失败，robocopy 退出码 $LASTEXITCODE" }
}

if ($AgentHostOnly) { Write-Host '[3/6] AgentHost-only 部署保留 Profile 运行状态' } elseif ($RestartProfile) {
  Write-Host "[3/6] 通过 Manager 启动或重启货车 Profile $targetProfile"
  Invoke-LocalRuntime 'restart'
} else { Write-Host '[3/6] 保留运行中的 Profile，重启后加载新插件' }
if ($EnableProfileListener) { Invoke-LocalRuntime 'enable-listener' }

if (-not $SkipProxy) {
  Write-Host '[4/6] 启动或复用 Windows 到 WSL 的直连代理'
  Invoke-ProfileProxy 'Ensure'
} else { Write-Host '[4/6] 跳过代理检查' }

if ($AgentHostOnly) { Write-Host '[5/6] AgentHost-only 部署跳过本机 AgentHost 操作' } elseif (-not $SkipWindowsAgentHostRestart) {
  Write-Host '[5/6] 构建并重启 Windows AgentHost（保留现有连接配置）'
  & pnpm --dir $repo --filter @superagent-studio/contracts build
  if ($LASTEXITCODE -ne 0) { throw "Contracts 构建失败，退出码 $LASTEXITCODE" }
  & pnpm --dir $repo --filter agent-host build
  if ($LASTEXITCODE -ne 0) { throw "Windows AgentHost 构建失败，退出码 $LASTEXITCODE" }
  if (-not (Test-Path -LiteralPath $AgentHostConfig -PathType Leaf)) { throw "找不到 AgentHost 配置文件：$AgentHostConfig（可使用 -AgentHostConfig 指定）" }
  $AgentHostConfig = (Resolve-Path -LiteralPath $AgentHostConfig).Path
  & $node '--disable-warning=ExperimentalWarning' (Join-Path $agentHostPackage 'lib/cli.js') restart --config $AgentHostConfig --detach
  if ($LASTEXITCODE -ne 0) { throw "Windows AgentHost 重启失败，退出码 $LASTEXITCODE" }
  Invoke-LocalRuntime 'check-hub'
} else { Write-Host '[5/6] 跳过 Windows AgentHost 重启' }

if ($DeployServer63) {
  Write-Host '[6/6] 更新 63 服务器 AgentHost，直连 SuperAgent（不经过 Hub）'
  if (-not (Test-Path -LiteralPath $CredentialsFile -PathType Leaf)) { throw '找不到服务器凭据文件' }
  $proxyUrl = "ws://${listenHost}:$listenPort/ws/nodes"
  $identity = (Get-Content -Raw -LiteralPath (Join-Path $manager 'state/profile-lifecycle.json') | ConvertFrom-Json).profiles.$targetProfile.identity
  if ($identity.profile -ne $targetProfile -or !$identity.port) { throw '无法确认 63 对应的面板端口' }
  $py = @'
import os, json, base64, hashlib, paramiko, sys, uuid, time, urllib.request, stat
from pathlib import Path

def read_env(path):
    vals = {}
    for line in open(path, encoding='utf-8'):
        line = line.strip()
        if line and not line.startswith('#') and '=' in line:
            k, v = line.split('=', 1)
            vals[k.strip()] = v.strip().strip('"').strip("'")
    return vals

local, credentials_file, host, url, panel_port = sys.argv[1:]
vals = read_env(credentials_file)
transport = paramiko.Transport((host, 22))
transport.start_client(timeout=15)
key = transport.get_remote_server_key()
fingerprint = base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip('=')
if key.get_name() != 'ssh-ed25519' or fingerprint != 'fGy0KZN5N6wncmLOgQAwzB+kNVSAzZ5yiBX7ANxiWFU':
    transport.close()
    raise SystemExit('63 服务器 SSH 主机指纹不匹配，拒绝部署')
transport.auth_password(vals['HOST_10_1_30_63_USER'], vals['HOST_10_1_30_63_PASS'])
if not transport.is_authenticated():
    raise SystemExit('63 服务器 SSH 身份验证失败')
sftp = paramiko.SFTPClient.from_transport(transport)
root = '/opt/agent-host'
config_path = root + '/agent-host.config.json'
try:
    with sftp.open(config_path, 'r') as source: previous = json.loads(source.read().decode('utf-8'))
except FileNotFoundError:
    previous = {}
config = dict(previous)
config.setdefault('nodeId', 'kylin-' + host.replace('.', '-'))
config.setdefault('stateDir', root + '/state')
ui = dict(config.get('ui') or {})
if not ui.get('host') or ui.get('host') in ('127.0.0.1', 'localhost', '::1'):
    ui['host'] = '0.0.0.0'
ui.setdefault('port', 19831)
config['ui'] = ui
servers = config.get('servers', [])
endpoint = next((dict(item) for item in servers if item.get('url') == url), None)
if (config.get('hub') or {}).get('enabled', bool(config.get('hub'))) or any(item.get('url') != url for item in servers):
    raise SystemExit('63 已有不同的连接配置，请先在该机核对直连目标，未更改服务')
token = os.environ.get('AGENTHOST_SUPERAGENT_TOKEN') or (endpoint or {}).get('token')
if not token:
    raise SystemExit('缺少 SuperAgent 连接令牌；请设置 AGENTHOST_SUPERAGENT_TOKEN，或先在 63 上配置直连令牌')
config['servers'] = [{**(endpoint or {}), 'url': url, 'token': token}]
if config.get('serversEnabled') is False: config['serversEnabled'] = True
sftp.get_channel().settimeout(45)
unit = 'agent-host.service'
panel = urllib.request.build_opener(urllib.request.ProxyHandler({}))
request = urllib.request.Request('http://127.0.0.1:' + str(int(panel_port)) + '/orchestrator/api/execution/remote-nodes',
                                headers={'x-orchestrator-request': '1'})

def node_record():
    with panel.open(request, timeout=5) as response:
        nodes = json.load(response)
    return next((entry for entry in nodes if entry['nodeId'] == config['nodeId']), {})

def run(command, failure):
    with transport.open_session(timeout=15) as channel:
        channel.settimeout(90)
        channel.set_combine_stderr(True)
        channel.exec_command(command)
        result = channel.makefile('rb').read()
        if channel.recv_exit_status() != 0:
            raise RuntimeError(failure)
        return result.decode(errors='replace').strip()

def restart():
    run(f'sudo -n systemctl restart {unit} && sudo -n systemctl is-active --quiet {unit}', '63 服务重启失败')

def upload(stage):
    files = sorted((Path(local) / 'lib').rglob('*')) + [Path(local) / 'package.json']
    count = 0
    for source in files:
        target = stage + '/' + source.relative_to(local).as_posix()
        if source.is_symlink(): raise RuntimeError('构建产物包含软链接')
        if source.is_dir():
            sftp.mkdir(target, 0o755)
            continue
        digest = hashlib.sha256(source.read_bytes()).digest()
        sftp.put(str(source), target)
        sftp.chmod(target, 0o755 if source.name == 'agent-host.js' else 0o644)
        with sftp.open(target, 'rb') as uploaded:
            if hashlib.sha256(uploaded.read()).digest() != digest:
                raise RuntimeError('63 暂存文件校验失败')
        count += 1
    print(f'63 暂存完成，{count} 个文件 SHA-256 一致', flush=True)

def deploy():
    stage = root + '/.deploy-' + uuid.uuid4().hex
    sftp.mkdir(stage, 0o700)
    sftp.mkdir(stage + '/lib', 0o755)
    upload(stage)
    names = ['lib', 'package.json']
    if config != previous:
        names.append('agent-host.config.json')
        with sftp.open(stage + '/agent-host.config.json', 'wx') as output:
            output.chmod(0o600)
            output.write(json.dumps(config, indent=2) + '\n')
    old_pid = run(f'systemctl show -p MainPID --value {unit}', '无法读取 63 服务状态')
    if not old_pid.isdigit(): raise RuntimeError('63 服务 PID 无效')
    binary = f'/proc/{old_pid}/exe' if old_pid != '0' else 'node'
    run(f'cd {stage} && {binary} lib/agent-host.js --help >/dev/null', '63 暂存入口加载失败，请核对 Node 和运行依赖')
    if old_pid != '0':
        run(f'test -z "$(cat /proc/{old_pid}/task/{old_pid}/children 2>/dev/null || true)"', '63 服务仍有子进程，未切换版本')
    before = node_record()
    if before.get('activeAttempts') or before.get('runningCount'):
        raise RuntimeError('63 仍有活动执行，未切换版本')
    changes = []
    try:
        for name in names:
            target = root + '/' + name
            staged = stage + '/' + name
            try: original = sftp.lstat(target)
            except FileNotFoundError: original = None
            if original:
                if stat.S_ISLNK(original.st_mode): raise RuntimeError('63 目标路径不能是软链接')
                if original.st_uid != sftp.stat(staged).st_uid:
                    sftp.chown(staged, original.st_uid, original.st_gid)
                saved = stage + '/previous-' + name
                sftp.rename(target, saved)
                changes.append((saved, target))
            sftp.rename(staged, target)
            changes.append((target, staged))
        restart()
        deadline = time.monotonic() + 65
        while time.monotonic() < deadline:
            time.sleep(1)
            current = node_record()
            incarnation = current.get('nodeIncarnation')
            if current.get('status') == 'online' and incarnation and incarnation != before.get('nodeIncarnation'):
                pid = run(f'systemctl is-active --quiet {unit} && systemctl show -p MainPID --value {unit}', '63 服务未保持运行')
                if pid.isdigit() and pid not in ('0', old_pid):
                    print(f'63 AgentHost PID {pid}，新实例已直连，旧版保留在 {stage}')
                    return
        raise RuntimeError('63 新实例未在目标 Profile 上线')
    except Exception:
        if changes:
            print(f'63 部署未完成，正在恢复旧版，备份目录 {stage}', flush=True)
            for source, destination in reversed(changes): sftp.rename(source, destination)
            if old_pid != '0': restart()
        raise

for directory in (root, root + '/locale', root + '/state'):
    try: sftp.mkdir(directory)
    except IOError:
        if not stat.S_ISDIR(sftp.lstat(directory).st_mode): raise
lock = root + '/.deploy-lock'
try:
    sftp.mkdir(lock, 0o700)
    try: deploy()
    finally: sftp.rmdir(lock)
finally:
    sftp.close()
    transport.close()
'@
  $OutputEncoding = [Text.UTF8Encoding]::new($false)
  $py | & python.exe -X utf8 - $agentHostBundle $CredentialsFile $server63 $proxyUrl $identity.port
  if ($LASTEXITCODE -ne 0) { throw "63 服务器部署失败，退出码 $LASTEXITCODE" }
  Invoke-ProfileProxy 'Wait'
} else { Write-Host '[6/6] 跳过 63 服务器部署' }

Write-Host '全部所选更新步骤已完成。'
