[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$Action = 'status',

    [Parameter(Position = 1)]
    [string]$Target = 'all',

    [int]$TimeoutSec = 60,

    [int]$Tail = 40
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoRoot

$Action = ($Action + '').Trim().ToLowerInvariant()
$Target = ($Target + '').Trim().ToLowerInvariant()
if ($Target -eq '' -or $Target -eq 'both') { $Target = 'all' }
if ($Target -eq 'main' -or $Target -eq 'farm' -or $Target -eq 'qqfarm' -or $Target -eq 'bot-service') { $Target = 'bot' }
if ($Target -eq 'session' -or $Target -eq 'session-host' -or $Target -eq 'sessionhost') { $Target = 'host' }

$KeeperPort = 6001
if ($env:CODE_KEEPER_PORT) {
    try { $KeeperPort = [int]$env:CODE_KEEPER_PORT } catch { $KeeperPort = 6001 }
}
$KeeperHost = '127.0.0.1'
if ($env:CODE_KEEPER_HOST) { $KeeperHost = [string]$env:CODE_KEEPER_HOST }
$KeeperProbeHost = $KeeperHost
if ($KeeperProbeHost -eq '0.0.0.0' -or $KeeperProbeHost -eq '::') { $KeeperProbeHost = '127.0.0.1' }

$HostPort = 6002
if ($env:SESSION_HOST_PORT) {
    try { $HostPort = [int]$env:SESSION_HOST_PORT } catch { $HostPort = 6002 }
}
$HostBind = '127.0.0.1'
if ($env:SESSION_HOST_HOST) { $HostBind = [string]$env:SESSION_HOST_HOST }
$HostProbeHost = $HostBind
if ($HostProbeHost -eq '0.0.0.0' -or $HostProbeHost -eq '::') { $HostProbeHost = '127.0.0.1' }

$BotPort = 6000
if ($env:ADMIN_PORT) {
    try { $BotPort = [int]$env:ADMIN_PORT } catch { $BotPort = 6000 }
}

$KeeperPidFile = Join-Path $RepoRoot 'keeper.pid'
$HostPidFile = Join-Path $RepoRoot 'host.pid'
$BotPidFile = Join-Path $RepoRoot 'bot.pid'
$KeeperOutLog = Join-Path $RepoRoot 'keeper.out.log'
$KeeperErrLog = Join-Path $RepoRoot 'keeper.err.log'
$HostOutLog = Join-Path $RepoRoot 'host.out.log'
$HostErrLog = Join-Path $RepoRoot 'host.err.log'
$BotOutLog = Join-Path $RepoRoot 'bot.out.log'
$BotErrLog = Join-Path $RepoRoot 'bot.err.log'

$KeeperHealthUrl = 'http://' + $KeeperProbeHost + ':' + $KeeperPort + '/health'
$HostHealthUrl = 'http://' + $HostProbeHost + ':' + $HostPort + '/health'
$BotHealthUrl = 'http://127.0.0.1:' + $BotPort + '/api/game-version'
$KeeperUrl = 'http://' + $KeeperProbeHost + ':' + $KeeperPort
$HostUrl = 'http://' + $HostProbeHost + ':' + $HostPort

function Write-Info([string]$Message) { Write-Host ('[INFO] ' + $Message) }
function Write-Ok([string]$Message) { Write-Host ('[ OK ] ' + $Message) -ForegroundColor Green }
function Write-Warn([string]$Message) { Write-Host ('[WARN] ' + $Message) -ForegroundColor Yellow }
function Write-Err([string]$Message) { Write-Host ('[FAIL] ' + $Message) -ForegroundColor Red }

function Show-Usage {
    Write-Host @'
QQ Farm 服务管理（唯一入口：code-keeper + session-host + 主挂机 + NapCat 多号）

双击 keeper.bat 可打开交互菜单（不带参数即菜单，带参数则直通执行）。

【服务 · 一键启停】
  .\keeper.ps1 start all        启动全部（code-keeper -> session-host -> 主挂机 -> NapCat 容器）
  .\keeper.ps1 start keeper     只启动 code-keeper（:6001）
  .\keeper.ps1 start host       只启动 session-host（:6002，保活 Worker）
  .\keeper.ps1 start bot        只启动主挂机进程（:6000 面板）
  .\keeper.ps1 stop all         停止全部（含 NapCat 容器，登录态保留）
  .\keeper.ps1 restart [all|keeper|host|bot]
【状态与日志】
  .\keeper.ps1 status           查看运行状态与最近日志位置
  .\keeper.ps1 logs [all|keeper|host|bot] [-Tail 40]
【构建更新】
  .\keeper.ps1 build            强制重建 core 与 web（更新代码后：先 build 再 restart）
【NapCat 多号（QQ 扫码一次，长期自动挂机）】
  .\keeper.ps1 napcat init      生成 napcat-accounts.json 模板（首次必做）
  .\keeper.ps1 napcat all       一键：启动容器 + 等待扫码 + 自动绑定 keeper
  .\keeper.ps1 napcat start     只启动 NapCat 容器
  .\keeper.ps1 napcat bind      等待各 QQ 扫码就绪并自动 bind-qq
  .\keeper.ps1 napcat status    容器与插件状态（含 WebUI 地址提示）
  .\keeper.ps1 napcat stop      停止容器（登录态保留在 napcat/data/）
  .\keeper.ps1 napcat restart   重启容器
  .\keeper.ps1 napcat logs      容器最近日志
【守护与开机自启】
  .\keeper.ps1 watch start      启动守护：三服务异常自动拉起（start all 自动开启）
  .\keeper.ps1 watch stop       停止守护（stop/restart 会自动先停守护）
  .\keeper.ps1 watch status     守护与三服务状态
  .\keeper.ps1 boot             start all + 守护（供开机自启调用）
  .\keeper.ps1 autostart install|uninstall|status   开机登录自启（Windows 计划任务）

环境变量：ADMIN_PORT=6000  CODE_KEEPER_PORT=6001  SESSION_HOST_PORT=6002  CODE_KEEPER_HOST  CODE_KEEPER_TOKEN  SESSION_HOST_HOST  SESSION_HOST_TOKEN  FARM_DATA_DIR  CODE_KEEPER_DATA_DIR  FARM_CODE_KEEPER_URL  FARM_SESSION_HOST_URL  WATCH_INTERVAL_SEC  NAPCAT_BASE_IMAGE

说明：
  - 面板入口统一 http://127.0.0.1:6000；6001/6002 仅本机；NapCat WebUI 端口见 napcat-accounts.json（默认 6101 起）。
  - NapCat 容器随 start all / stop all 一键启停；单独重启某个服务不影响 NapCat 容器。
  - 完整登录/更新/排障手册见 docs/login-runbook.md。
'@
}

#region ===== 通用工具（pnpm / docker / 进程） =====

function Get-NodeExe {
    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node -or -not $node.Source) {
        throw '未找到 node.exe，请先安装 Node.js 并加入 PATH'
    }
    return $node.Source
}

function Invoke-Pnpm {
    param([string[]]$Arguments)
    $pnpm = Get-Command pnpm -ErrorAction SilentlyContinue
    if ($pnpm) {
        & $pnpm.Source @Arguments
        return $LASTEXITCODE
    }
    $corepack = Get-Command corepack -ErrorAction SilentlyContinue
    if ($corepack) {
        & $corepack.Source pnpm @Arguments
        return $LASTEXITCODE
    }
    throw '未找到 pnpm 或 corepack，无法自动构建'
}

#region ===== 构建产物（core / web / 镜像） =====

function Ensure-CoreArtifacts {
    $needCore = (-not (Test-Path (Join-Path $RepoRoot 'core/client.js'))) -or
        (-not (Test-Path (Join-Path $RepoRoot 'core/dist/runtime/runtime-engine.js'))) -or
        (-not (Test-Path (Join-Path $RepoRoot 'core/dist/code-keeper/index.js'))) -or
        (-not (Test-Path (Join-Path $RepoRoot 'core/dist/session-host/index.js'))) -or
        (-not (Test-Path (Join-Path $RepoRoot 'core/dist/core/worker.js')))
    if ($needCore) {
        Write-Info '未检测到完整的 core 构建产物，正在执行 pnpm -C core build:ts ...'
        $code = Invoke-Pnpm @('-C', 'core', 'build:ts')
        if ($code -ne 0) { throw 'core 构建失败，请先手动执行 pnpm -C core build:ts 检查' }
    }
    if (-not (Test-Path (Join-Path $RepoRoot 'core/dist/code-keeper/index.js'))) {
        throw '缺少 core/dist/code-keeper/index.js，请先执行 pnpm -C core build:ts'
    }
    if (-not (Test-Path (Join-Path $RepoRoot 'core/dist/session-host/index.js'))) {
        throw '缺少 core/dist/session-host/index.js，请先执行 pnpm -C core build:ts'
    }
}

function Ensure-WebArtifacts {
    if (Test-Path (Join-Path $RepoRoot 'web/dist/index.html')) { return }
    Write-Info '未检测到 web/dist/index.html，正在执行 pnpm -C web build ...'
    $code = Invoke-Pnpm @('-C', 'web', 'build')
    if ($code -ne 0) { throw 'web 构建失败，请先手动执行 pnpm -C web build 检查' }
}

function Invoke-ForcedBuild {
    Write-Info '强制重建 core（pnpm -C core build:ts）...'
    $code = Invoke-Pnpm @('-C', 'core', 'build:ts')
    if ($code -ne 0) { throw 'core 构建失败，请检查 TypeScript 错误' }
    Write-Info '强制重建 web（pnpm -C web build）...'
    $code = Invoke-Pnpm @('-C', 'web', 'build')
    if ($code -ne 0) { throw 'web 构建失败，请检查前端构建错误' }
    Write-Ok 'core 与 web 产物已重建'
}

#region ===== 托管服务：keeper / session-host / 主挂机 =====

function Get-ManagedSpec([string]$Name) {
    if ($Name -eq 'keeper') {
        return @{
            Name        = 'code-keeper'
            Entry       = 'core/dist/code-keeper/index.js'
            ExtraArgs   = @('serve')
            Marker      = 'code-keeper[\\/]index\.js'
            PidFile     = $KeeperPidFile
            OutLog      = $KeeperOutLog
            ErrLog      = $KeeperErrLog
            Port        = $KeeperPort
            HealthUrl   = $KeeperHealthUrl
            DisplayUrl  = $KeeperUrl
        }
    }
    if ($Name -eq 'host') {
        return @{
            Name        = 'session-host'
            Entry       = 'core/dist/session-host/index.js'
            ExtraArgs   = @()
            Marker      = 'session-host[\\/]index\.js'
            PidFile     = $HostPidFile
            OutLog      = $HostOutLog
            ErrLog      = $HostErrLog
            Port        = $HostPort
            HealthUrl   = $HostHealthUrl
            DisplayUrl  = $HostUrl
        }
    }
    return @{
        Name        = '主挂机进程'
        Entry       = 'core/client.js'
        ExtraArgs   = @()
        Marker      = 'core[\\/]client\.js'
        PidFile     = $BotPidFile
        OutLog      = $BotOutLog
        ErrLog      = $BotErrLog
        Port        = $BotPort
        HealthUrl   = $BotHealthUrl
        DisplayUrl  = 'http://127.0.0.1:' + $BotPort
    }
}

function Read-PidFile([string]$PidFile) {
    if (-not (Test-Path -LiteralPath $PidFile)) { return $null }
    try {
        $raw = Get-Content -LiteralPath $PidFile -Raw -ErrorAction Stop
        if (-not $raw) { return $null }
        return ($raw | ConvertFrom-Json)
    } catch {
        return $null
    }
}

function Save-PidFile([string]$PidFile, [string]$Name, [int]$ProcessId, [string]$Entry, [int]$Port) {
    $data = [ordered]@{
        name      = $Name
        pid       = $ProcessId
        entry     = $Entry
        port      = $Port
        startedAt = (Get-Date).ToString('o')
    }
    $json = $data | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($PidFile, $json, (New-Object System.Text.ASCIIEncoding))
}

function Get-ProcessCommandLine([int]$ProcessId) {
    try {
        $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $ProcessId) -ErrorAction Stop
        if ($proc) {
            return @{ Name = [string]$proc.Name; CommandLine = [string]$proc.CommandLine; ProcessId = [int]$proc.ProcessId }
        }
    } catch {
    }
    return $null
}

function Get-ManagedProcess([string]$Name) {
    $spec = Get-ManagedSpec $Name
    $state = Read-PidFile $spec.PidFile
    if (-not $state) { return $null }
    $pidValue = 0
    try { $pidValue = [int]$state.pid } catch { return $null }
    if ($pidValue -le 0) { return $null }
    $proc = Get-ProcessCommandLine $pidValue
    if (-not $proc) { return $null }
    if ($proc.Name -notmatch '^node(\.exe)?$') { return $null }
    $marker = $spec.Marker
    if ($proc.CommandLine -notmatch $marker) { return $null }
    return @{ ProcessId = $pidValue; CommandLine = $proc.CommandLine; State = $state }
}

function Get-PortListenerPid([int]$Port) {
    try {
        $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop | Select-Object -First 1
        if ($conn) { return [int]$conn.OwningProcess }
    } catch {
    }
    try {
        $lines = & netstat.exe -ano -p TCP 2>$null
        foreach ($line in $lines) {
            $text = [string]$line
            if ($text -match ('[:.]' + $Port + '\s') -and $text -match 'LISTENING') {
                $parts = $text.Trim() -split '\s+'
                $last = $parts[$parts.Length - 1]
                if ($last -match '^\d+$') { return [int]$last }
            }
        }
    } catch {
    }
    return $null
}

function Test-Health([string]$Url) {
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec 2 -ErrorAction Stop
        if ([int]$resp.StatusCode -lt 200 -or [int]$resp.StatusCode -ge 300) { return $false }
        try {
            $json = $resp.Content | ConvertFrom-Json
            if ($null -ne $json -and $json.PSObject.Properties.Name -contains 'ok') { return ($json.ok -eq $true) }
        } catch {
        }
        return $true
    } catch {
        return $false
    }
}

function Show-ServiceLogs([string]$Name, [int]$Lines = 40) {
    $spec = Get-ManagedSpec $Name
    foreach ($item in @(
        @{ Title = $spec.Name + ' stdout: ' + $spec.OutLog; Path = $spec.OutLog },
        @{ Title = $spec.Name + ' stderr: ' + $spec.ErrLog; Path = $spec.ErrLog }
    )) {
        if (Test-Path -LiteralPath $item.Path) {
            $content = @(Get-Content -LiteralPath $item.Path -Tail $Lines -Encoding UTF8 -ErrorAction SilentlyContinue)
            if ($content.Count -gt 0) {
                Write-Host ('--- ' + $item.Title + ' ---')
                foreach ($line in $content) { Write-Host $line }
            }
        }
    }
}

function Wait-ServiceHealthy([string]$Name, [int]$ProcessId, [string]$HealthUrl, [int]$Seconds) {
    $spec = Get-ManagedSpec $Name
    $deadline = (Get-Date).AddSeconds([Math]::Max(3, $Seconds))
    while ((Get-Date) -lt $deadline) {
        if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) {
            Write-Err ($spec.Name + ' 进程已提前退出（PID=' + $ProcessId + '）')
            Show-ServiceLogs $Name 30
            return $false
        }
        if (Test-Health $HealthUrl) { return $true }
        Start-Sleep -Milliseconds 400
    }
    Write-Err ($spec.Name + ' 启动后等待健康检查超时：' + $HealthUrl)
    Show-ServiceLogs $Name 30
    return $false
}

function Stop-ProcessTreeAndWait([int]$ProcessId, [string]$DisplayName) {
    Write-Info ('正在停止 ' + $DisplayName + ' (PID ' + $ProcessId + ') ...')
    try {
        & taskkill.exe /PID $ProcessId /T /F 2>$null | Out-Null
    } catch {
    }
    for ($i = 0; $i -lt 20; $i++) {
        if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { return $true }
        Start-Sleep -Milliseconds 300
    }
    try {
        Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
    } catch {
    }
    Start-Sleep -Milliseconds 300
    return (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue))
}

function Start-ManagedService([string]$Name) {
    if ($Name -eq 'keeper') {
        return (Start-KeeperService)
    }
    if ($Name -eq 'host') {
        return (Start-HostService)
    }
    return (Start-BotService)
}

function Start-KeeperService {
    Ensure-CoreArtifacts
    $spec = Get-ManagedSpec 'keeper'
    $existing = Get-ManagedProcess 'keeper'
    if ($existing) {
        Write-Ok ($spec.Name + ' 已在运行，PID=' + $existing.ProcessId + '，地址 ' + $spec.DisplayUrl)
        return $true
    }
    if (Test-Path -LiteralPath $KeeperPidFile) { Remove-Item -LiteralPath $KeeperPidFile -Force -ErrorAction SilentlyContinue }
    $portOwner = Get-PortListenerPid $KeeperPort
    if ($portOwner) {
        Write-Err ('端口 ' + $KeeperPort + ' 已被其他进程占用（PID=' + $portOwner + '），请先释放端口或修改 CODE_KEEPER_PORT')
        return $false
    }
    $node = Get-NodeExe
    Remove-Item -LiteralPath $KeeperOutLog -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $KeeperErrLog -Force -ErrorAction SilentlyContinue
    $env:CODE_KEEPER_PORT = [string]$KeeperPort
    $env:CODE_KEEPER_HOST = $KeeperHost
    $startArgs = @($spec.Entry) + $spec.ExtraArgs
    $proc = Start-Process -FilePath $node -ArgumentList $startArgs -WorkingDirectory $RepoRoot `
        -WindowStyle Hidden -RedirectStandardOutput $KeeperOutLog -RedirectStandardError $KeeperErrLog -PassThru
    Save-PidFile $KeeperPidFile 'keeper' $proc.Id $spec.Entry $KeeperPort
    Write-Info ('已拉起 ' + $spec.Name + '，PID=' + $proc.Id + '，等待健康检查 ...')
    if (-not (Wait-ServiceHealthy 'keeper' $proc.Id $spec.HealthUrl $TimeoutSec)) {
        Stop-ProcessTreeAndWait $proc.Id $spec.Name | Out-Null
        Remove-Item -LiteralPath $KeeperPidFile -Force -ErrorAction SilentlyContinue
        return $false
    }
    Write-Ok ($spec.Name + ' 启动成功：PID=' + $proc.Id + '，地址 ' + $spec.DisplayUrl + '，日志 ' + $KeeperOutLog)
    return $true
}

function Start-HostService {
    Ensure-CoreArtifacts
    $spec = Get-ManagedSpec 'host'
    $existing = Get-ManagedProcess 'host'
    if ($existing) {
        Write-Ok ($spec.Name + ' 已在运行，PID=' + $existing.ProcessId + '，地址 ' + $spec.DisplayUrl)
        return $true
    }
    if (Test-Path -LiteralPath $HostPidFile) { Remove-Item -LiteralPath $HostPidFile -Force -ErrorAction SilentlyContinue }
    $portOwner = Get-PortListenerPid $HostPort
    if ($portOwner) {
        Write-Err ('端口 ' + $HostPort + ' 已被其他进程占用（PID=' + $portOwner + '），请先释放端口或修改 SESSION_HOST_PORT')
        return $false
    }
    $node = Get-NodeExe
    Remove-Item -LiteralPath $HostOutLog -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $HostErrLog -Force -ErrorAction SilentlyContinue
    $env:SESSION_HOST_PORT = [string]$HostPort
    $env:SESSION_HOST_HOST = $HostBind
    $startArgs = @($spec.Entry) + $spec.ExtraArgs
    $proc = Start-Process -FilePath $node -ArgumentList $startArgs -WorkingDirectory $RepoRoot `
        -WindowStyle Hidden -RedirectStandardOutput $HostOutLog -RedirectStandardError $HostErrLog -PassThru
    Save-PidFile $HostPidFile 'host' $proc.Id $spec.Entry $HostPort
    Write-Info ('已拉起 ' + $spec.Name + '，PID=' + $proc.Id + '，等待健康检查 ...')
    if (-not (Wait-ServiceHealthy 'host' $proc.Id $spec.HealthUrl $TimeoutSec)) {
        Stop-ProcessTreeAndWait $proc.Id $spec.Name | Out-Null
        Remove-Item -LiteralPath $HostPidFile -Force -ErrorAction SilentlyContinue
        return $false
    }
    Write-Ok ($spec.Name + ' 启动成功：PID=' + $proc.Id + '，地址 ' + $spec.DisplayUrl + '，日志 ' + $HostOutLog)
    return $true
}

function Start-BotService {
    Ensure-CoreArtifacts
    Ensure-WebArtifacts
    $spec = Get-ManagedSpec 'bot'
    $existing = Get-ManagedProcess 'bot'
    if ($existing) {
        Write-Ok ($spec.Name + ' 已在运行，PID=' + $existing.ProcessId + '，地址 ' + $spec.DisplayUrl)
        return $true
    }
    if (Test-Path -LiteralPath $BotPidFile) { Remove-Item -LiteralPath $BotPidFile -Force -ErrorAction SilentlyContinue }
    $portOwner = Get-PortListenerPid $BotPort
    if ($portOwner) {
        Write-Err ('端口 ' + $BotPort + ' 已被其他进程占用（PID=' + $portOwner + '）。如果是旧入口脚本启动的实例，请先运行 .\keeper.ps1 stop bot 或手动停止')
        return $false
    }

    if (-not $env:FARM_CODE_KEEPER_URL) {
        $env:FARM_CODE_KEEPER_URL = $KeeperUrl
    }
    if ((-not $env:FARM_CODE_KEEPER_TOKEN) -and $env:CODE_KEEPER_TOKEN) {
        $env:FARM_CODE_KEEPER_TOKEN = $env:CODE_KEEPER_TOKEN
    }
    if (-not $env:FARM_SESSION_HOST_URL) {
        $env:FARM_SESSION_HOST_URL = $HostUrl
    }
    if ((-not $env:FARM_SESSION_HOST_TOKEN) -and $env:SESSION_HOST_TOKEN) {
        $env:FARM_SESSION_HOST_TOKEN = $env:SESSION_HOST_TOKEN
    }
    if (-not (Test-Health $KeeperHealthUrl)) {
        Write-Warn ('code-keeper 当前未运行（' + $KeeperHealthUrl + ' 无响应）；主进程已配置 FARM_CODE_KEEPER_URL=' + $env:FARM_CODE_KEEPER_URL + '，关联 keeper 的账号启动时取 Code 会失败。可先运行：.\keeper.ps1 start keeper')
    }
    if (-not (Test-Health $HostHealthUrl)) {
        Write-Warn ('session-host 当前未运行（' + $HostHealthUrl + ' 无响应）；主进程已配置 FARM_SESSION_HOST_URL=' + $env:FARM_SESSION_HOST_URL + '，worker 将无法启动。可先运行：.\keeper.ps1 start host')
    }
    Write-Info ('主进程将使用 code-keeper：' + $env:FARM_CODE_KEEPER_URL + '；session-host：' + $env:FARM_SESSION_HOST_URL)

    $node = Get-NodeExe
    Remove-Item -LiteralPath $BotOutLog -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $BotErrLog -Force -ErrorAction SilentlyContinue
    $startArgs = @($spec.Entry) + $spec.ExtraArgs
    $proc = Start-Process -FilePath $node -ArgumentList $startArgs -WorkingDirectory $RepoRoot `
        -WindowStyle Hidden -RedirectStandardOutput $BotOutLog -RedirectStandardError $BotErrLog -PassThru
    Save-PidFile $BotPidFile 'bot' $proc.Id $spec.Entry $BotPort
    Write-Info ('已拉起 ' + $spec.Name + '，PID=' + $proc.Id + '，等待健康检查 ...')
    if (-not (Wait-ServiceHealthy 'bot' $proc.Id $spec.HealthUrl $TimeoutSec)) {
        Stop-ProcessTreeAndWait $proc.Id $spec.Name | Out-Null
        Remove-Item -LiteralPath $BotPidFile -Force -ErrorAction SilentlyContinue
        return $false
    }
    Write-Ok ($spec.Name + ' 启动成功：PID=' + $proc.Id + '，面板 ' + $spec.DisplayUrl + '，日志 ' + $BotOutLog)
    return $true
}

function Stop-ManagedService([string]$Name) {
    $spec = Get-ManagedSpec $Name
    $managed = Get-ManagedProcess $Name
    if (-not $managed) {
        if (Test-Path -LiteralPath $spec.PidFile) { Remove-Item -LiteralPath $spec.PidFile -Force -ErrorAction SilentlyContinue }
        Write-Info ($spec.Name + ' 当前未运行（无受管 PID）')
        return $true
    }
    $stopped = Stop-ProcessTreeAndWait $managed.ProcessId $spec.Name
    Remove-Item -LiteralPath $spec.PidFile -Force -ErrorAction SilentlyContinue
    if (-not $stopped) {
        Write-Err ($spec.Name + ' 停止失败，PID=' + $managed.ProcessId + ' 仍存在')
        return $false
    }
    $portOwner = Get-PortListenerPid $spec.Port
    if ($portOwner) {
        Write-Warn ('已停止受管进程，但端口 ' + $spec.Port + ' 仍由 PID=' + $portOwner + ' 监听（可能是子进程或其它实例）')
    }
    Write-Ok ($spec.Name + ' 已停止')
    return $true
}

function Show-Status {
    Write-Host '================ QQ Farm 服务状态 ================'
    foreach ($name in @('keeper', 'host', 'bot')) {
        $spec = Get-ManagedSpec $name
        $managed = Get-ManagedProcess $name
        $health = Test-Health $spec.HealthUrl
        $portOwner = Get-PortListenerPid $spec.Port
        if ($managed) {
            $stateText = '运行中 PID=' + $managed.ProcessId
        } elseif ($portOwner) {
            $stateText = '未受本脚本管理，但端口 ' + $spec.Port + ' 被 PID=' + $portOwner + ' 监听'
        } else {
            $stateText = '已停止'
        }
        $healthText = if ($health) { '健康检查正常' } else { '健康检查未响应' }
        Write-Host ('- ' + $spec.Name + '：' + $stateText + '，' + $healthText + '，地址 ' + $spec.DisplayUrl)
        Write-Host ('  日志：' + $spec.OutLog + ' / ' + $spec.ErrLog)
    }
    Write-Host ('keeper 数据目录：' + $(if ($env:CODE_KEEPER_DATA_DIR) { $env:CODE_KEEPER_DATA_DIR } else { 'core/data/code-keeper' }))
    Write-Host ('主进程与 session-host 数据目录：' + $(if ($env:FARM_DATA_DIR) { $env:FARM_DATA_DIR } else { 'core/data' }))
    Write-Host '=================================================='
}

function Show-ManagerLogs([string]$WhichName, [int]$Lines) {
    if ($WhichName -eq 'all' -or $WhichName -eq 'keeper') { Show-ServiceLogs 'keeper' $Lines }
    if ($WhichName -eq 'all' -or $WhichName -eq 'host') { Show-ServiceLogs 'host' $Lines }
    if ($WhichName -eq 'all' -or $WhichName -eq 'bot') { Show-ServiceLogs 'bot' $Lines }
}

#region ===== 交互菜单 =====

function Show-Menu {
    while ($true) {
        Write-Host ''
        Write-Host '=================================================='
        Write-Host '   QQ Farm 服务管理（面板 http://127.0.0.1:6000）'
        Write-Host '   首次挂 QQ：先选 20 生成账号清单并填 QQ 号，再选 13'
        Write-Host '=================================================='
        Write-Host '【服务 · 一键启停】'
        Write-Host '  1. 启动全部（keeper -> session-host -> 主挂机 -> NapCat 容器）'
        Write-Host '  2. 停止全部（主挂机 -> session-host -> keeper -> NapCat 容器）'
        Write-Host '  3. 重启全部'
        Write-Host '  4. 启动 code-keeper        5. 停止 code-keeper'
        Write-Host '  6. 启动 session-host       7. 停止 session-host'
        Write-Host '  8. 启动主挂机              9. 停止主挂机'
        Write-Host '【状态与日志】'
        Write-Host ' 10. 查看运行状态           11. 查看最近日志'
        Write-Host '【构建更新】'
        Write-Host ' 12. 强制重建产物（更新代码后：先 12 再 3）'
        Write-Host '【NapCat 多号（QQ 扫码一次，长期自动挂机）】'
        Write-Host ' 13. NapCat 一键（启动容器 + 扫码绑定）'
        Write-Host ' 14. 启动 NapCat 容器       15. 等待扫码并绑定 keeper'
        Write-Host ' 16. NapCat 状态            17. 停止 NapCat 容器（登录态保留）'
        Write-Host ' 18. 重启 NapCat 容器       19. NapCat 容器日志'
        Write-Host ' 20. 生成 NapCat 账号清单模板（首次必做）'
        Write-Host '【守护与开机自启】'
        Write-Host ' 21. 开启守护（服务异常自动拉起）'
        Write-Host ' 22. 停止守护               23. 守护状态'
        Write-Host ' 24. 安装开机自启（推荐）   25. 卸载开机自启'
        Write-Host '  0. 退出'
        Write-Host '=================================================='
        $choice = Read-Host '请输入序号后按回车'
        if ($null -eq $choice) { return 0 }
        $choice = $choice.Trim()
        if ($choice -eq '0') { return 0 }
        try {
            switch ($choice) {
                '1' { [void](Start-Target 'all') }
                '2' { [void](Stop-Target 'all') }
                '3' { [void](Stop-Target 'all'); Start-Sleep -Milliseconds 500; [void](Start-Target 'all') }
                '4' { [void](Start-Target 'keeper') }
                '5' { [void](Stop-Target 'keeper') }
                '6' { [void](Start-Target 'host') }
                '7' { [void](Stop-Target 'host') }
                '8' { [void](Start-Target 'bot') }
                '9' { [void](Stop-Target 'bot') }
                '10' { Show-Status }
                '11' { Show-ManagerLogs 'all' $Tail }
                '12' { Invoke-ForcedBuild }
                '13' { Invoke-NapCatAction 'all' }
                '14' { Invoke-NapCatAction 'start' }
                '15' { Invoke-NapCatAction 'bind' }
                '16' { Invoke-NapCatAction 'status' }
                '17' { Invoke-NapCatAction 'stop' }
                '18' { Invoke-NapCatAction 'restart' }
                '19' { Invoke-NapCatAction 'logs' }
                '20' { Invoke-NapCatAction 'init' }
                '21' { Invoke-WatchAction 'start' }
                '22' { Invoke-WatchAction 'stop' }
                '23' { Invoke-WatchAction 'status' }
                '24' { Invoke-AutostartAction 'install' }
                '25' { Invoke-AutostartAction 'uninstall' }
                default { Write-Warn '无效序号，请重新输入' }
            }
        } catch {
            Write-Err ([string]$_.Exception.Message)
        }
        Write-Host ''
        [void](Read-Host '按回车返回菜单')
    }
}

#region ===== 一键启停编排 =====

#region ===== NapCat 多号管理（QQ 扫码一次，长期挂机） =====

# ===== NapCat 多号一键管理 =====
# 账号清单：仓库根目录 napcat-accounts.json（模板见 napcat-accounts.example.json）：
# { "image": "qqfarm-napcat:latest", "accounts": [ { "id": "qq1", "name": "QQ一号", "uin": "10000000001", "port": 6101 }, ... ] }
# 每个账号一个容器，登录态持久化在 napcat/data/<id>/；端口映射到宿主机 <port>:6099。
$NapCatAccountsFile = Join-Path $RepoRoot 'napcat-accounts.json'
$NapCatDefaultImage = 'qqfarm-napcat:latest'
$NapCatContainerPrefix = 'qqfarm-napcat-'
$NapCatDataDir = Join-Path $RepoRoot 'napcat/data'

function Get-NapCatAccounts {
    if (-not (Test-Path -LiteralPath $NapCatAccountsFile)) {
        throw ("缺少账号清单 {0}；请先复制 napcat-accounts.example.json 为 napcat-accounts.json 并填入 QQ 号" -f $NapCatAccountsFile)
    }
    try {
        $config = Get-Content -LiteralPath $NapCatAccountsFile -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        throw ("napcat-accounts.json 不是合法 JSON：{0}" -f $_.Exception.Message)
    }
    $accounts = @($config.accounts)
    if ($accounts.Count -eq 0) { throw 'napcat-accounts.json 未配置任何账号' }
    $ports = @{}
    foreach ($account in $accounts) {
        if (-not $account.id -or -not ($account.id -match '^[A-Za-z0-9_-]{1,40}$')) {
            throw ("账号 id 非法：{0}（仅限字母数字_-，最长 40）" -f $account.id)
        }
        $uin = "$($account.uin)".Trim()
        if ($uin -notmatch '^\d{5,20}$') { throw ("账号 {0} 的 uin 必须是 5-20 位数字" -f $account.id) }
        $port = [int]$account.port
        if ($port -lt 1024 -or $port -gt 65535) { throw ("账号 {0} 的端口非法：{1}" -f $account.id, $account.port) }
        if ($ports.ContainsKey($port)) { throw ("端口重复：{0}" -f $port) }
        $ports[$port] = $account.id
    }
    return @{ accounts = $accounts; image = $(if ($config.image) { [string]$config.image } else { $NapCatDefaultImage }) }
}

function Get-NapCatDocker {
    $docker = Get-Command docker -ErrorAction SilentlyContinue
    if (-not $docker -or -not $docker.Source) {
        throw '未找到 docker 命令；请先安装并启动 Docker Desktop'
    }
    return $docker.Source
}

function Invoke-Docker {
    param([string[]]$Arguments)
    $docker = Get-NapCatDocker
    & $docker @Arguments
}

function Get-NapCatBaseCandidates($Config) {
    $list = @()
    if ($env:NAPCAT_BASE_IMAGE) { $list += ([string]$env:NAPCAT_BASE_IMAGE).Trim() }
    if ($Config -and $Config.baseImage) { $list += ([string]$Config.baseImage).Trim() }
    $list += 'fanstudio2077/napcat-docker:latest'
    $list += 'dockerproxy.net/fanstudio2077/napcat-docker:latest'
    $list += 'docker.1ms.run/fanstudio2077/napcat-docker:latest'
    $list += 'docker.1panel.live/fanstudio2077/napcat-docker:latest'
    $list += 'mlikiowa/napcat-docker:latest'
    $seen = @{}
    $out = @()
    foreach ($candidate in $list) {
        if ($candidate -and -not $seen.ContainsKey($candidate)) { $seen[$candidate] = 1; $out += $candidate }
    }
    return $out
}

function Ensure-NapCatImage([string]$Image, $Config) {
    [void](Invoke-Docker @('image', 'inspect', $Image))
    if ($LASTEXITCODE -eq 0) { return }
    $candidates = Get-NapCatBaseCandidates $Config
    $baseTag = 'qqfarm-napcat-base:latest'
    $pulledFrom = ''
    foreach ($candidate in $candidates) {
        Write-Info ("尝试拉取 NapCat 底包 {0}（官方 Hub 源已下架，按社区副本与加速源逐个尝试）..." -f $candidate)
        [void](Invoke-Docker @('pull', $candidate))
        if ($LASTEXITCODE -eq 0) {
            [void](Invoke-Docker @('tag', $candidate, $baseTag))
            if ($LASTEXITCODE -eq 0) { $pulledFrom = $candidate; break }
        }
    }
    if (-not $pulledFrom) {
        $bashCmd = Get-Command bash -ErrorAction SilentlyContinue
        $pullScript = Join-Path $RepoRoot 'tools/napcat-oci-pull.sh'
        if ($bashCmd -and (Test-Path -LiteralPath $pullScript)) {
            Write-Info 'daemon 拉取失败，回退手动组装器（curl 断点续传 + docker load）...'
            & $bashCmd.Source $pullScript $Image
            if ($LASTEXITCODE -eq 0) { return }
            Write-Warn '手动组装器未成功，将按底包缺失继续报错'
        } else {
            Write-Warn '未找到 bash，无法运行手动组装器 tools/napcat-oci-pull.sh'
        }
        $msgParts = @(
            "NapCat 底包拉取失败：官方 mlikiowa/napcat-docker 已于 2026-11 从 Docker Hub 下架，社区副本与加速源均未成功。"
            "可设置环境变量 NAPCAT_BASE_IMAGE，或在 napcat-accounts.json 中加 'baseImage' 字段指向可用副本后重试。"
        )
        throw ($msgParts -join "")
    }
    Write-Info ("底包就绪（{0}），构建最终镜像 {1} ..." -f $pulledFrom, $Image)
    [void](Invoke-Docker @('build', '--build-arg', ("NAPCAT_IMAGE={0}" -f $baseTag), '-f', 'napcat/Dockerfile', '-t', $Image, '.'))
    if ($LASTEXITCODE -ne 0) { throw ("NapCat 镜像构建失败：{0}" -f $Image) }
    Write-Ok ("NapCat 镜像已就绪：{0}" -f $Image)
}

function Get-NapCatContainerName($Account) { return ($NapCatContainerPrefix + $Account.id) }

function Get-NapCatContainerState([string]$ContainerName) {
    $lines = Invoke-Docker @('ps', '-a', '--filter', ("name=^{0}$" -f $ContainerName), '--format', '{{.Names}} {{.State}}')
    if ($LASTEXITCODE -ne 0) { return $null }
    $line = ($lines | Out-String).Trim()
    if (-not $line) { return $null }
    $parts = $line -split '\s+', 2
    $stateText = ''
    if ($parts.Count -gt 1) { $stateText = [string]$parts[1] }
    return @{ name = [string]$parts[0]; state = $stateText }
}

function Start-NapCatInstance($Account, [string]$Image) {
    $container = Get-NapCatContainerName $Account
    $state = Get-NapCatContainerState $container
    if ($state -and $state.state -eq 'running') {
        Write-Ok ("{0} 已在运行（{1}）" -f $container, $Account.id)
        return
    }
    if ($state) {
        Write-Info ("启动已存在容器 {0} ..." -f $container)
        [void](Invoke-Docker @('start', $container))
        return
    }
    $dataDir = Join-Path $NapCatDataDir $Account.id
    if (-not (Test-Path -LiteralPath $dataDir)) {
        New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
    }
    $deviceName = if ($Account.name) { [string]$Account.name } else { [string]$Account.id }
    Write-Info ("创建容器 {0}（端口 {1} -> 6099）..." -f $container, $Account.port)
    [void](Invoke-Docker @(
        'run', '-d', '--name', $container, '--restart', 'unless-stopped',
        '-e', 'TZ=Asia/Shanghai',
        '-e', ("NAPCAT_DEVICE_NAME={0}" -f $deviceName),
        '-p', ("{0}:6099" -f $Account.port),
        '-v', ("{0}:/app/napcat" -f $dataDir),
        $Image
    ))
    if ($LASTEXITCODE -ne 0) { throw ("容器创建失败：{0}" -f $container) }
}

function Stop-NapCatInstance($Account) {
    $container = Get-NapCatContainerName $Account
    $state = Get-NapCatContainerState $container
    if (-not $state -or $state.state -ne 'running') { return $true }
    Write-Info ("停止容器 {0}（登录态保留在 napcat/data/{1}/）..." -f $container, $Account.id)
    [void](Invoke-Docker @('stop', $container))
    return $true
}

function Get-NapCatToken($Account) {
    $container = Get-NapCatContainerName $Account
    $lines = Invoke-Docker @('exec', $container, 'cat', '/app/napcat-auth/token')
    if ($LASTEXITCODE -ne 0) { return '' }
    return (($lines | Out-String).Trim())
}

function Get-NapCatPluginStatus($Account, [string]$Token) {
    $endpoint = "http://127.0.0.1:{0}/plugin/qq-miniapp-openauth/api/status" -f $Account.port
    try {
        return Invoke-RestMethod -Uri $endpoint -Headers @{ Authorization = ("Bearer {0}" -f $Token) } -TimeoutSec 5
    } catch {
        return $null
    }
}

function Wait-NapCatReady($Account, [int]$TimeoutSec) {
    $container = Get-NapCatContainerName $Account
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSec)
    $lastHintAt = [DateTime]::MinValue
    while ([DateTime]::UtcNow -lt $deadline) {
        $state = Get-NapCatContainerState $container
        if (-not $state -or $state.state -ne 'running') {
            throw ("容器 {0} 未运行；先执行 keeper.ps1 napcat start，或用 napcat logs 查看报错" -f $container)
        }
        $token = Get-NapCatToken $Account
        $status = $null
        if ($token) { $status = Get-NapCatPluginStatus $Account $token }
        if ($status -and $status.ok -and $status.ready) {
            $currentUin = "$($status.uin)".Trim()
            $expectedUin = "$($Account.uin)".Trim()
            if ($currentUin -eq $expectedUin) {
                Write-Ok ("{0}（{1}）QQ 已登录且插件就绪" -f $container, $Account.id)
                return @{ token = $token; status = $status }
            }
            throw ("容器 {0} 当前登录的是 {1}，与配置的 {2} 不一致；请在 WebUI 登录正确 QQ 后重试" -f $container, $currentUin, $expectedUin)
        }
        if (([DateTime]::UtcNow - $lastHintAt).TotalSeconds -ge 30) {
            $lastHintAt = [DateTime]::UtcNow
            Write-Info ("等待 {0} 扫码登录：浏览器打开 http://127.0.0.1:{1}（token 见下方）或 docker logs -f {2} 里扫二维码" -f $Account.name, $Account.port, $container)
            $tokenHint = Get-NapCatToken $Account
            if ($tokenHint) { Write-Host ("    WebUI token（{0}）：{1}" -f $Account.id, $tokenHint) }
        }
        Start-Sleep -Seconds 5
    }
    throw ("等待 {0} 扫码超时（{1} 秒）；请完成扫码后重新执行 keeper.ps1 napcat bind" -f $Account.name, $TimeoutSec)
}

function Invoke-NapCatBind($Account, [string]$Token) {
    Write-Info ("绑定 keeper 账号 {0}（{1}）..." -f $Account.id, $Account.name)
    Invoke-Pnpm @('code-keeper', 'bind-qq',
        '--id', $Account.id,
        '--name', $Account.name,
        '--uin', ("{0}" -f $Account.uin),
        '--endpoint', ("http://127.0.0.1:{0}/plugin/qq-miniapp-openauth/api" -f $Account.port),
        '--token', $Token)
    if ($LASTEXITCODE -ne 0) { throw ("bind-qq 失败：{0}" -f $Account.id) }
}

#region ===== NapCat 子命令分发 =====

function Invoke-NapCatAction([string]$SubAction) {
    if ($SubAction -eq 'init') {
        if (Test-Path -LiteralPath $NapCatAccountsFile) {
            Write-Ok ('napcat-accounts.json 已存在：' + $NapCatAccountsFile)
            Write-Info '编辑其中的 uin 为真实 QQ 号后，运行 .\keeper.ps1 napcat all 即可一键启动并绑定'
        } else {
            Copy-Item -LiteralPath (Join-Path $RepoRoot 'napcat-accounts.example.json') -Destination $NapCatAccountsFile
            Write-Ok ('已生成 ' + $NapCatAccountsFile + '，请编辑 4 个账号的 uin 为真实 QQ 号')
            Write-Info '填好后运行：.\keeper.ps1 napcat all（启动容器 + 扫码 + 自动绑定）'
        }
        return
    }
    $config = Get-NapCatAccounts
    $image = $(if ($config.image) { [string]$config.image } else { $NapCatDefaultImage })
    Ensure-NapCatImage $image $config
    switch ($SubAction) {
        'start' {
            foreach ($account in $config.accounts) { Start-NapCatInstance $account $image }
            Write-Ok '全部 NapCat 容器已启动；未登录的 QQ 请按提示在 WebUI 扫码，然后执行 keeper.ps1 napcat bind'
        }
        'bind' {
            $waitSec = [Math]::Max($TimeoutSec, 600)
            foreach ($account in $config.accounts) {
                $ready = Wait-NapCatReady $account $waitSec
                Invoke-NapCatBind $account $ready.token
            }
            Write-Ok '全部 QQ 已绑定到 code-keeper；重启主挂机后会自动用这些号取 Code 登录'
        }
        'all' {
            foreach ($account in $config.accounts) { Start-NapCatInstance $account $image }
            $waitSec = [Math]::Max($TimeoutSec, 600)
            foreach ($account in $config.accounts) {
                $ready = Wait-NapCatReady $account $waitSec
                Invoke-NapCatBind $account $ready.token
            }
            Write-Ok '一键完成：容器启动 + 扫码绑定；面板 http://127.0.0.1:6000 添加对应 QQ 账号即可'
        }
        'status' {
            foreach ($account in $config.accounts) {
                $container = Get-NapCatContainerName $account
                $state = Get-NapCatContainerState $container
                $readyText = 'n/a'
                $uinText = 'n/a'
                $stateText = 'missing'
                if ($state) { $stateText = $state.state }
                if ($state -and $state.state -eq 'running') {
                    $token = Get-NapCatToken $account
                    $status = Get-NapCatPluginStatus $account $token
                    if (-not $status) { $readyText = 'unreachable' }
                    elseif ($status.ok -eq $true) { $readyText = "$($status.ready)"; $uinText = "$($status.uin)" }
                    elseif ($status.code -eq -1) { $readyText = '等待扫码' }
                    else { $readyText = "code=$($status.code)" }
                } else { $readyText = 'stopped' }
                Write-Host ("{0}  id={1}  port={2}  state={3}  ready={4}  uin={5}" -f $container, $account.id, $account.port, $stateText, $readyText, $uinText)
            }
        }
        'stop' {
            foreach ($account in $config.accounts) { [void](Stop-NapCatInstance $account) }
            Write-Ok '全部 NapCat 容器已停止（登录态保留）'
        }
        'restart' {
            foreach ($account in $config.accounts) {
                [void](Stop-NapCatInstance $account)
                Start-NapCatInstance $account $image
            }
            Write-Ok '全部 NapCat 容器已重启；自动登录失效时按提示重新扫码'
        }
        'logs' {
            foreach ($account in $config.accounts) {
                $container = Get-NapCatContainerName $account
                Write-Host ''
                Write-Host ("===== {0}（{1}，端口 {2}）最近 {3} 行 =====" -f $container, $account.id, $account.port, $Tail)
                [void](Invoke-Docker @('logs', '--tail', "$Tail", $container))
            }
        }
        default {
            Show-Usage
            exit 2
        }
    }
}

#region ===== 守护与开机自启 =====

# ===== 守护进程：保持 keeper / session-host / 主挂机 常驻 =====
# watch start 后以后台隐藏进程运行 watchloop：周期检查三服务健康，连续 2 次异常自动拉起，失败按退避重试。
# stop / restart 任意服务时会先停守护，避免“刚 stop 又被拉起”；start all 会自动开启守护。
$WatchPidFile = Join-Path $RepoRoot 'keeper-watch.pid'
$WatchOutLog = Join-Path $RepoRoot 'keeper-watch.out.log'
$WatchErrLog = Join-Path $RepoRoot 'keeper-watch.err.log'
$AutostartTaskName = 'QQFarmKeeperAutostart'
$AutostartCmdFile = Join-Path $RepoRoot 'keeper-boot.cmd'

function Get-WatchIntervalSec {
    $raw = $env:WATCH_INTERVAL_SEC
    if ($raw) {
        $parsed = 0
        if ([int]::TryParse([string]$raw, [ref]$parsed) -and $parsed -ge 5) { return $parsed }
    }
    return 20
}

function Get-WatchProcess {
    $state = Read-PidFile $WatchPidFile
    if (-not $state) { return $null }
    $pidValue = 0
    try { $pidValue = [int]$state.pid } catch { return $null }
    if ($pidValue -le 0) { return $null }
    $proc = Get-ProcessCommandLine $pidValue
    if (-not $proc) { return $null }
    if ($proc.Name -notmatch '^(powershell|pwsh)(\.exe)?$') { return $null }
    if ($proc.CommandLine -notmatch 'watchloop') { return $null }
    return @{ ProcessId = $pidValue; CommandLine = $proc.CommandLine; State = $state }
}

function Start-WatchService {
    $existing = Get-WatchProcess
    if ($existing) {
        Write-Ok ('守护进程已在运行，PID=' + $existing.ProcessId + '（每 ' + (Get-WatchIntervalSec) + ' 秒巡检一次）')
        return $true
    }
    if (Test-Path -LiteralPath $WatchPidFile) { Remove-Item -LiteralPath $WatchPidFile -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $WatchOutLog -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $WatchErrLog -Force -ErrorAction SilentlyContinue
    $currentHost = Get-Process -Id $PID -ErrorAction SilentlyContinue
    $psExe = if ($currentHost -and $currentHost.Path) { $currentHost.Path } else { Join-Path $PSHOME 'powershell.exe' }
    $startArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $RepoRoot 'keeper.ps1'), '-Action', 'watchloop')
    $proc = Start-Process -FilePath $psExe -ArgumentList $startArgs -WorkingDirectory $RepoRoot `
        -WindowStyle Hidden -RedirectStandardOutput $WatchOutLog -RedirectStandardError $WatchErrLog -PassThru
    Save-PidFile $WatchPidFile 'watch' $proc.Id 'keeper.ps1(watchloop)' 0
    Write-Ok ('守护进程已启动：PID=' + $proc.Id + '，日志 ' + $WatchOutLog + '（keeper/session-host/主挂机异常退出会自动拉起）')
    return $true
}

function Ensure-WatchRunning {
    if (Get-WatchProcess) { return }
    try {
        [void](Start-WatchService)
    } catch {
        Write-Warn ('守护进程启动失败：' + $_.Exception.Message)
    }
}

function Stop-WatchService {
    $existing = Get-WatchProcess
    if (-not $existing) {
        if (Test-Path -LiteralPath $WatchPidFile) { Remove-Item -LiteralPath $WatchPidFile -Force -ErrorAction SilentlyContinue }
        return $true
    }
    [void](Stop-ProcessTreeAndWait $existing.ProcessId '守护进程')
    Remove-Item -LiteralPath $WatchPidFile -Force -ErrorAction SilentlyContinue
    Write-Ok '守护进程已停止（此后服务异常不会自动拉起）'
    return $true
}

function Invoke-WatchLoop {
    $self = Read-PidFile $WatchPidFile
    if (-not $self) { return }
    $interval = Get-WatchIntervalSec
    Write-Host ('[watch] 守护循环启动，巡检间隔 ' + $interval + ' 秒（PID=' + $PID + '）')
    $failCounts = @{}
    $backoffUntil = @{}
    while ($true) {
        $selfNow = Read-PidFile $WatchPidFile
        if (-not $selfNow) { Write-Host '[watch] PID 文件已移除，守护退出'; break }
        try { if ([int]$selfNow.pid -ne $PID) { Write-Host '[watch] PID 已被替换，旧守护退出'; break } } catch { break }
        foreach ($name in @('keeper', 'host', 'bot')) {
            $spec = Get-ManagedSpec $name
            $proc = Get-ManagedProcess $name
            $healthy = $false
            if ($proc) { $healthy = Test-Health $spec.HealthUrl }
            if ($healthy) {
                if ($failCounts.ContainsKey($name)) { $failCounts.Remove($name) }
                continue
            }
            $nowTicks = [DateTime]::UtcNow.Ticks
            $untilTicks = 0
            if ($backoffUntil.ContainsKey($name)) { $untilTicks = $backoffUntil[$name] }
            if ($nowTicks -lt $untilTicks) { continue }
            $fails = 0
            if ($failCounts.ContainsKey($name)) { $fails = $failCounts[$name] }
            $fails += 1
            $failCounts[$name] = $fails
            if ($fails -lt 2) { continue }
            Write-Host ('[watch] ' + (Get-Date).ToString('HH:mm:ss') + ' ' + $spec.Name + ' 异常（连续 ' + $fails + ' 次），尝试拉起 ...')
            $ok = $false
            try { $ok = Start-ManagedService $name } catch { Write-Host ('[watch] 拉起报错：' + $_.Exception.Message) }
            if ($ok) {
                $failCounts.Remove($name)
                Write-Host ('[watch] ' + $spec.Name + ' 已恢复')
            } else {
                $delay = [Math]::Min(600, 60 * [Math]::Pow(2, [Math]::Min(4, $fails - 2)))
                $backoffUntil[$name] = [DateTime]::UtcNow.AddSeconds($delay).Ticks
                Write-Host ('[watch] ' + $spec.Name + ' 拉起失败，' + $delay + ' 秒后重试')
            }
        }
        Start-Sleep -Seconds $interval
    }
}

function Invoke-WatchAction([string]$SubAction) {
    switch ($SubAction) {
        'start' { [void](Start-WatchService) }
        'stop' { [void](Stop-WatchService) }
        'status' {
            $existing = Get-WatchProcess
            if ($existing) {
                Write-Ok ('守护进程运行中：PID=' + $existing.ProcessId + '，启动于 ' + $existing.State.startedAt)
            } else {
                Write-Warn '守护进程未运行（服务异常不会自动拉起）；开启：.\keeper.ps1 watch start'
            }
            Show-Status
        }
        default { Show-Usage; exit 2 }
    }
}

function Invoke-BootAction {
    $ok = Start-Target 'all'
    if (-not $ok) { exit 1 }
    exit 0
}

function Invoke-AutostartAction([string]$SubAction) {
    switch ($SubAction) {
        'install' {
            $cmdLines = @(
                '@echo off',
                'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0keeper.ps1" -Action boot'
            )
            Set-Content -LiteralPath $AutostartCmdFile -Value $cmdLines -Encoding ASCII
            $taskArgs = ('powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $RepoRoot 'keeper.ps1') + '" -Action boot')
            & schtasks.exe /Create /F /TN $AutostartTaskName /SC ONLOGON /TR $taskArgs | Out-Null
            if ($LASTEXITCODE -ne 0) {
                Write-Err '计划任务创建失败；可手动以管理员运行：'
                Write-Host ('  schtasks /Create /F /TN ' + $AutostartTaskName + ' /SC ONLOGON /TR "' + $taskArgs + '"')
                exit 1
            }
            Write-Ok ('开机自启已安装：登录 Windows 后自动 start all + 守护（计划任务 ' + $AutostartTaskName + '）')
        }
        'uninstall' {
            & schtasks.exe /Delete /F /TN $AutostartTaskName 2>$null | Out-Null
            if ($LASTEXITCODE -ne 0) {
                Write-Warn ('计划任务 ' + $AutostartTaskName + ' 不存在或删除失败')
            } else {
                Write-Ok '开机自启已卸载'
            }
            if (Test-Path -LiteralPath $AutostartCmdFile) { Remove-Item -LiteralPath $AutostartCmdFile -Force -ErrorAction SilentlyContinue }
        }
        'status' {
            & schtasks.exe /Query /TN $AutostartTaskName 2>$null
            if ($LASTEXITCODE -ne 0) { Write-Warn ('开机自启未安装（计划任务 ' + $AutostartTaskName + ' 不存在）；安装：.\keeper.ps1 autostart install') }
        }
        default { Show-Usage; exit 2 }
    }
}

function Start-Target([string]$WhichName) {
    if ($WhichName -eq 'keeper') { return (Start-KeeperService) }
    if ($WhichName -eq 'host') { return (Start-HostService) }
    if ($WhichName -eq 'bot') { return (Start-BotService) }
    if (-not (Start-KeeperService)) { return $false }
    if (-not (Test-Health $KeeperHealthUrl)) { return $false }
    if (-not (Start-HostService)) {
        Write-Warn 'session-host 启动失败，code-keeper 保持运行；修复问题后可单独重新启动 session-host'
        return $false
    }
    if (-not (Start-BotService)) {
        Write-Warn '主挂机启动失败，code-keeper 与 session-host 保持运行；修复问题后可单独重新启动主进程'
        return $false
    }
    Ensure-WatchRunning

    # NapCat 多号容器一并拉起（未配置清单或 Docker 未运行时仅警告，不阻断核心服务）
    if (Test-Path -LiteralPath (Join-Path $RepoRoot 'napcat-accounts.json')) {
        try {
            Invoke-NapCatAction 'start'
        } catch {
            Write-Warn ('NapCat 容器启动失败（不影响三服务）：' + $_.Exception.Message)
        }
    }
    return $true
}

function Stop-Target([string]$WhichName) {
    Stop-WatchService | Out-Null
    if ($WhichName -eq 'keeper') { return (Stop-ManagedService 'keeper') }
    if ($WhichName -eq 'host') { return (Stop-ManagedService 'host') }
    if ($WhichName -eq 'bot') { return (Stop-ManagedService 'bot') }
    $okBot = Stop-ManagedService 'bot'
    $okHost = Stop-ManagedService 'host'
    $okKeeper = Stop-ManagedService 'keeper'

    # stop all 时 NapCat 容器一并停止（登录态保留在 napcat/data/，下次 start all 自动恢复）
    if (Test-Path -LiteralPath (Join-Path $RepoRoot 'napcat-accounts.json')) {
        try {
            Invoke-NapCatAction 'stop'
        } catch {
            Write-Warn ('NapCat 容器停止失败：' + $_.Exception.Message)
        }
    }
    return ($okBot -and $okHost -and $okKeeper)
}

if ($Action -eq 'help' -or $Action -eq '--help' -or $Action -eq '-h') {
    Show-Usage
    exit 0
}

if ($Action -eq 'menu') {
    try {
        $menuCode = Show-Menu
        exit $menuCode
    } catch {
        Write-Err ([string]$_.Exception.Message)
        exit 1
    }
}

try {
    switch ($Action) {
        'start' {
            if (@('all', 'keeper', 'host', 'bot') -notcontains $Target) { Show-Usage; exit 2 }
            $ok = Start-Target $Target
            if (-not $ok) { exit 1 }
            exit 0
        }
        'stop' {
            if (@('all', 'keeper', 'host', 'bot') -notcontains $Target) { Show-Usage; exit 2 }
            $ok = Stop-Target $Target
            if (-not $ok) { exit 1 }
            exit 0
        }
        'restart' {
            if (@('all', 'keeper', 'host', 'bot') -notcontains $Target) { Show-Usage; exit 2 }
            $okStop = Stop-Target $Target
            if (-not $okStop) { exit 1 }
            Start-Sleep -Milliseconds 500
            $okStart = Start-Target $Target
            if (-not $okStart) { exit 1 }
            if ($Target -ne 'all') { Write-Warn '守护进程已随停止关闭；如需保持自动拉起，请运行 .\keeper.ps1 watch start' }
            exit 0
        }
        'status' {
            Show-Status
            exit 0
        }
        'logs' {
            if (@('all', 'keeper', 'host', 'bot') -notcontains $Target) { Show-Usage; exit 2 }
            Show-ManagerLogs $Target $Tail
            exit 0
        }
        'watch' {
            if (@('start', 'stop', 'status') -notcontains $Target) { Show-Usage; exit 2 }
            Invoke-WatchAction $Target
            exit 0
        }
        'autostart' {
            if (@('install', 'uninstall', 'status') -notcontains $Target) { Show-Usage; exit 2 }
            Invoke-AutostartAction $Target
            exit 0
        }
        'boot' {
            Invoke-BootAction
        }
        'watchloop' {
            Invoke-WatchLoop
        }
        'build' {
            Invoke-ForcedBuild
            exit 0
        }
        'napcat' {
            if (@('start', 'bind', 'all', 'status', 'stop', 'restart', 'logs') -notcontains $Target) { Show-Usage; exit 2 }
            Invoke-NapCatAction $Target
            exit 0
        }
        default {
            Show-Usage
            exit 2
        }
    }
} catch {
    Write-Err ([string]$_.Exception.Message)
    exit 1
}
