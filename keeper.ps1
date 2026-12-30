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

$KeeperPort = 8788
if ($env:CODE_KEEPER_PORT) {
    try { $KeeperPort = [int]$env:CODE_KEEPER_PORT } catch { $KeeperPort = 8788 }
}
$KeeperHost = '127.0.0.1'
if ($env:CODE_KEEPER_HOST) { $KeeperHost = [string]$env:CODE_KEEPER_HOST }
$KeeperProbeHost = $KeeperHost
if ($KeeperProbeHost -eq '0.0.0.0' -or $KeeperProbeHost -eq '::') { $KeeperProbeHost = '127.0.0.1' }

$BotPort = 3007
if ($env:ADMIN_PORT) {
    try { $BotPort = [int]$env:ADMIN_PORT } catch { $BotPort = 3007 }
}

$KeeperPidFile = Join-Path $RepoRoot 'keeper.pid'
$BotPidFile = Join-Path $RepoRoot 'bot.pid'
$KeeperOutLog = Join-Path $RepoRoot 'keeper.out.log'
$KeeperErrLog = Join-Path $RepoRoot 'keeper.err.log'
$BotOutLog = Join-Path $RepoRoot 'bot.out.log'
$BotErrLog = Join-Path $RepoRoot 'bot.err.log'

$KeeperHealthUrl = 'http://' + $KeeperProbeHost + ':' + $KeeperPort + '/health'
$BotHealthUrl = 'http://127.0.0.1:' + $BotPort + '/api/game-version'
$KeeperUrl = 'http://' + $KeeperProbeHost + ':' + $KeeperPort

function Write-Info([string]$Message) { Write-Host ('[INFO] ' + $Message) }
function Write-Ok([string]$Message) { Write-Host ('[ OK ] ' + $Message) -ForegroundColor Green }
function Write-Warn([string]$Message) { Write-Host ('[WARN] ' + $Message) -ForegroundColor Yellow }
function Write-Err([string]$Message) { Write-Host ('[FAIL] ' + $Message) -ForegroundColor Red }

function Show-Usage {
    Write-Host @'
QQ Farm 服务管理脚本（code-keeper + 主挂机进程）

用法：
  .\keeper.ps1 start all       启动 code-keeper 和主挂机进程（先起 keeper）
  .\keeper.ps1 start keeper    只启动 code-keeper
  .\keeper.ps1 start bot       只启动主挂机进程（core/client.js）
  .\keeper.ps1 stop all        停止两者（先停主挂机再停 keeper）
  .\keeper.ps1 stop keeper     只停止 code-keeper
  .\keeper.ps1 stop bot        只停止主挂机进程
  .\keeper.ps1 restart [all|keeper|bot]
  .\keeper.ps1 status          查看运行状态与最近日志位置
  .\keeper.ps1 logs [all|keeper|bot] [-Tail 40]

环境变量（启动前可覆盖）：
  ADMIN_PORT                  主服务端口，默认 3007
  CODE_KEEPER_PORT            code-keeper 端口，默认 8788
  CODE_KEEPER_HOST            code-keeper 监听地址，默认 127.0.0.1
  CODE_KEEPER_TOKEN           keeper 管理令牌（自动同步给主进程 FARM_CODE_KEEPER_TOKEN）
  FARM_DATA_DIR               主进程数据目录，默认 core/data
  CODE_KEEPER_DATA_DIR        keeper 数据目录，默认 core/data/code-keeper
  FARM_CODE_KEEPER_URL        已显式设置时优先使用，否则主进程自动使用本机 keeper 地址
'@
}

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

function Ensure-CoreArtifacts {
    $needCore = (-not (Test-Path (Join-Path $RepoRoot 'core/client.js'))) -or
        (-not (Test-Path (Join-Path $RepoRoot 'core/dist/runtime/runtime-engine.js'))) -or
        (-not (Test-Path (Join-Path $RepoRoot 'core/dist/code-keeper/index.js')))
    if ($needCore) {
        Write-Info '未检测到完整的 core 构建产物，正在执行 pnpm -C core build:ts ...'
        $code = Invoke-Pnpm @('-C', 'core', 'build:ts')
        if ($code -ne 0) { throw 'core 构建失败，请先手动执行 pnpm -C core build:ts 检查' }
    }
    if (-not (Test-Path (Join-Path $RepoRoot 'core/dist/code-keeper/index.js'))) {
        throw '缺少 core/dist/code-keeper/index.js，请先执行 pnpm -C core build:ts'
    }
}

function Ensure-WebArtifacts {
    if (Test-Path (Join-Path $RepoRoot 'web/dist/index.html')) { return }
    Write-Info '未检测到 web/dist/index.html，正在执行 pnpm -C web build ...'
    $code = Invoke-Pnpm @('-C', 'web', 'build')
    if ($code -ne 0) { throw 'web 构建失败，请先手动执行 pnpm -C web build 检查' }
}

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
        Write-Err ('端口 ' + $BotPort + ' 已被其他进程占用（PID=' + $portOwner + '）。如果是旧的 start.bat 启动的实例，请先运行 stop.bat 或手动停止')
        return $false
    }

    if (-not $env:FARM_CODE_KEEPER_URL) {
        $env:FARM_CODE_KEEPER_URL = $KeeperUrl
    }
    if ((-not $env:FARM_CODE_KEEPER_TOKEN) -and $env:CODE_KEEPER_TOKEN) {
        $env:FARM_CODE_KEEPER_TOKEN = $env:CODE_KEEPER_TOKEN
    }
    if (-not (Test-Health $KeeperHealthUrl)) {
        Write-Warn ('code-keeper 当前未运行（' + $KeeperHealthUrl + ' 无响应）；主进程已配置 FARM_CODE_KEEPER_URL=' + $env:FARM_CODE_KEEPER_URL + '，关联 keeper 的账号启动时取 Code 会失败。可先运行：.\keeper.ps1 start keeper')
    }
    Write-Info ('主进程将使用 code-keeper：' + $env:FARM_CODE_KEEPER_URL)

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
    foreach ($name in @('keeper', 'bot')) {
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
    Write-Host ('主进程数据目录：' + $(if ($env:FARM_DATA_DIR) { $env:FARM_DATA_DIR } else { 'core/data' }))
    Write-Host '=================================================='
}

function Show-ManagerLogs([string]$WhichName, [int]$Lines) {
    if ($WhichName -eq 'all' -or $WhichName -eq 'keeper') { Show-ServiceLogs 'keeper' $Lines }
    if ($WhichName -eq 'all' -or $WhichName -eq 'bot') { Show-ServiceLogs 'bot' $Lines }
}

function Show-Menu {
    while ($true) {
        Write-Host ''
        Write-Host '============================================'
        Write-Host '  QQ Farm 服务管理（code-keeper + 主挂机）'
        Write-Host '============================================'
        Write-Host '  1. 启动全部（先 keeper 后主挂机）'
        Write-Host '  2. 停止全部（先主挂机后 keeper）'
        Write-Host '  3. 只启动 code-keeper'
        Write-Host '  4. 只停止 code-keeper'
        Write-Host '  5. 只启动主挂机进程'
        Write-Host '  6. 只停止主挂机进程'
        Write-Host '  7. 查看运行状态'
        Write-Host '  8. 重启全部'
        Write-Host '  9. 查看最近日志'
        Write-Host '  0. 退出'
        Write-Host '============================================'
        $choice = Read-Host '请输入序号后按回车'
        if ($null -eq $choice) { return 0 }
        $choice = $choice.Trim()
        if ($choice -eq '0') { return 0 }
        try {
            switch ($choice) {
                '1' { [void](Start-Target 'all') }
                '2' { [void](Stop-Target 'all') }
                '3' { [void](Start-Target 'keeper') }
                '4' { [void](Stop-Target 'keeper') }
                '5' { [void](Start-Target 'bot') }
                '6' { [void](Stop-Target 'bot') }
                '7' { Show-Status }
                '8' { [void](Stop-Target 'all'); Start-Sleep -Milliseconds 500; [void](Start-Target 'all') }
                '9' { Show-ManagerLogs 'all' $Tail }
                default { Write-Warn '无效序号，请重新输入' }
            }
        } catch {
            Write-Err ([string]$_.Exception.Message)
        }
        Write-Host ''
        [void](Read-Host '按回车返回菜单')
    }
}

function Start-Target([string]$WhichName) {
    if ($WhichName -eq 'keeper') { return (Start-KeeperService) }
    if ($WhichName -eq 'bot') { return (Start-BotService) }
    if (-not (Start-KeeperService)) { return $false }
    if (-not (Start-BotService)) {
        Write-Warn '主挂机启动失败，code-keeper 保持运行；修复问题后可单独重新启动主进程'
        return $false
    }
    return $true
}

function Stop-Target([string]$WhichName) {
    if ($WhichName -eq 'keeper') { return (Stop-ManagedService 'keeper') }
    if ($WhichName -eq 'bot') { return (Stop-ManagedService 'bot') }
    $okBot = Stop-ManagedService 'bot'
    $okKeeper = Stop-ManagedService 'keeper'
    return ($okBot -and $okKeeper)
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
            if (@('all', 'keeper', 'bot') -notcontains $Target) { Show-Usage; exit 2 }
            $ok = Start-Target $Target
            if (-not $ok) { exit 1 }
            exit 0
        }
        'stop' {
            if (@('all', 'keeper', 'bot') -notcontains $Target) { Show-Usage; exit 2 }
            $ok = Stop-Target $Target
            if (-not $ok) { exit 1 }
            exit 0
        }
        'restart' {
            if (@('all', 'keeper', 'bot') -notcontains $Target) { Show-Usage; exit 2 }
            $okStop = Stop-Target $Target
            if (-not $okStop) { exit 1 }
            Start-Sleep -Milliseconds 500
            $okStart = Start-Target $Target
            if (-not $okStart) { exit 1 }
            exit 0
        }
        'status' {
            Show-Status
            exit 0
        }
        'logs' {
            if (@('all', 'keeper', 'bot') -notcontains $Target) { Show-Usage; exit 2 }
            Show-ManagerLogs $Target $Tail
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
