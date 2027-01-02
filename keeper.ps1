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

$BotPort = 6060
if ($env:ADMIN_PORT) {
    try { $BotPort = [int]$env:ADMIN_PORT } catch { $BotPort = 6060 }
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
QQ Farm 服务管理（唯一入口：code-keeper + session-host + 主挂机）

双击 keeper.bat 可打开交互菜单（不带参数即菜单，带参数则直通执行）。

【服务 · 一键启停】
  .\keeper.ps1 start all        启动全部（code-keeper -> session-host -> 主挂机）
  .\keeper.ps1 start keeper     只启动 code-keeper（:6001）
  .\keeper.ps1 start host       只启动 session-host（:6002，保活 Worker）
  .\keeper.ps1 start bot        只启动主挂机进程（:6060 面板）
  .\keeper.ps1 stop all         停止全部
  .\keeper.ps1 restart [all|keeper|host|bot]
【状态与日志】
  .\keeper.ps1 status           查看运行状态与最近日志位置
  .\keeper.ps1 logs [all|keeper|host|bot] [-Tail 40]
【构建更新】
  .\keeper.ps1 build            强制重建 core 与 web（更新代码后：先 build 再 restart）
【守护与开机自启】
  .\keeper.ps1 watch start      启动守护：三服务异常自动拉起（start all 自动开启）
  .\keeper.ps1 watch stop       停止守护（stop/restart 会自动先停守护）
  .\keeper.ps1 watch status     守护与三服务状态
  .\keeper.ps1 boot             start all + 守护（供开机自启调用）
  .\keeper.ps1 autostart install|uninstall|status   开机登录自启（Windows 计划任务）

环境变量：ADMIN_PORT=6060  CODE_KEEPER_PORT=6001  SESSION_HOST_PORT=6002  CODE_KEEPER_HOST  CODE_KEEPER_TOKEN  SESSION_HOST_HOST  SESSION_HOST_TOKEN  FARM_DATA_DIR  CODE_KEEPER_DATA_DIR  FARM_CODE_KEEPER_URL  FARM_SESSION_HOST_URL  WATCH_INTERVAL_SEC

说明：
  - 面板入口统一 http://127.0.0.1:6060；6001/6002 仅本机。
  - QQ 多号挂机已改走官方 Windows QQ + CodeHelper 路线（NapCat 路线随上游停止维护而下线），见 docs/login-runbook.md。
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
        Write-Host '   QQ Farm 服务管理（面板 http://127.0.0.1:6060）'
        Write-Host '   QQ 多号改走官方 Windows QQ + CodeHelper 路线（见 docs/login-runbook.md）'
        Write-Host '=================================================='
        Write-Host '【服务 · 一键启停】'
        Write-Host '  1. 启动全部（keeper -> session-host -> 主挂机）'
        Write-Host '  2. 停止全部（主挂机 -> session-host -> keeper）'
        Write-Host '  3. 重启全部'
        Write-Host '  4. 启动 code-keeper        5. 停止 code-keeper'
        Write-Host '  6. 启动 session-host       7. 停止 session-host'
        Write-Host '  8. 启动主挂机              9. 停止主挂机'
        Write-Host '【状态与日志】'
        Write-Host ' 10. 查看运行状态           11. 查看最近日志'
        Write-Host '【构建更新】'
        Write-Host ' 12. 强制重建产物（更新代码后：先 12 再 3）'
        Write-Host '【守护与开机自启】'
        Write-Host ' 13. 开启守护（服务异常自动拉起）'
        Write-Host ' 14. 停止守护               15. 守护状态'
        Write-Host ' 16. 安装开机自启（推荐）   17. 卸载开机自启'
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
                '13' { Invoke-WatchAction 'start' }
                '14' { Invoke-WatchAction 'stop' }
                '15' { Invoke-WatchAction 'status' }
                '16' { Invoke-AutostartAction 'install' }
                '17' { Invoke-AutostartAction 'uninstall' }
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
        default {
            Show-Usage
            exit 2
        }
    }
} catch {
    Write-Err ([string]$_.Exception.Message)
    exit 1
}
