param([switch]$NoBrowser, [switch]$Lan)
$ErrorActionPreference = 'Stop'
# lan-access.txt is UTF-8 without BOM. Windows PowerShell 5.1 reads files as ANSI by
# default, so Chinese text and the QR block characters would be garbled here.
# Switch the console to UTF-8 before printing anything.
# Keep comments in this file ASCII-only: PS 5.1 parses .ps1 as ANSI, and non-ASCII
# bytes can swallow following ASCII characters and break the parser.
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}
$appRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$dataRoot = Join-Path $appRoot 'data'
$localUrl = 'http://127.0.0.1:47821'
$lockFile = Join-Path $dataRoot 'service.lock'
$errLog = Join-Path $dataRoot 'service-error.log'
function Get-LibraryHealth {
    try { return Invoke-RestMethod -Uri "$localUrl/health" -TimeoutSec 2 } catch { return $null }
}
function Get-CodeStamp {
    $stamp = 0
    foreach ($dir in @((Join-Path $appRoot 'src'), (Join-Path $appRoot 'public'))) {
        foreach ($file in Get-ChildItem -LiteralPath $dir -File) {
            $ms = [Math]::Floor(($file.LastWriteTimeUtc - [datetime]'1970-01-01').TotalMilliseconds)
            if ($ms -gt $stamp) { $stamp = $ms }
        }
    }
    return $stamp
}
function Show-LanInfo {
    $file = Join-Path $dataRoot 'lan-access.txt'
    if (-not (Test-Path -LiteralPath $file)) { return }
    Write-Output ''
    Write-Output '============== 手机访问信息 =============='
    # 必须指定 UTF8：文件由 Node 以 UTF-8 写入，默认按 ANSI 读会变成乱码
    Get-Content -LiteralPath $file -Encoding UTF8 | ForEach-Object { Write-Output $_ }
    Write-Output '=========================================='
    Write-Output ''
}
try {
    $runtimeFile = Join-Path $dataRoot 'runtime.json'
    $health = Get-LibraryHealth
    if ($health) {
        if (-not (Test-Path -LiteralPath $runtimeFile)) { throw 'Port 47821 is in use by another program.' }
        $runtimeInfo = Get-Content -LiteralPath $runtimeFile -Raw | ConvertFrom-Json
        if ($health.app -ne 'local-video-library' -or $health.instance -ne $runtimeInfo.instance) { throw 'Port 47821 belongs to another application or video library.' }
        # 当前在跑的是「仅本机」还是「局域网」？优先看 health，其次看 runtime.json。
        $runningLan = $false
        if ($null -ne $health.lan) { $runningLan = [bool]$health.lan }
        elseif ($null -ne $runtimeInfo.lan) { $runningLan = [bool]$runtimeInfo.lan }
        $wantLan = [bool]$Lan
        $codeCurrent = ($health.codeStamp -and $health.codeStamp -eq (Get-CodeStamp))
        if ($codeCurrent -and ($runningLan -eq $wantLan)) {
            if (-not $NoBrowser) { Start-Process $localUrl }
            Write-Output 'Yingku is already running.'
            if ($Lan) { Show-LanInfo }
            exit 0
        }
        # 代码过期，或运行模式与这次要求不同（例如从仅本机切到局域网），都要重启
        $why = if ($runningLan -ne $wantLan) { 'Switching access mode' } else { 'Detected updated code' }
        Invoke-RestMethod -Uri "$localUrl/internal/stop" -Method Post -Headers @{ 'x-local-stop-token' = $runtimeInfo.controlSecret } | Out-Null
        # Wait until health, service.lock and runtime.json are all gone, otherwise the new process fails to take the lock.
        for ($attempt = 0; $attempt -lt 80 -and ((Get-LibraryHealth) -or (Test-Path -LiteralPath $lockFile) -or (Test-Path -LiteralPath $runtimeFile)); $attempt++) { Start-Sleep -Milliseconds 150 }
        if ((Get-LibraryHealth) -or (Test-Path -LiteralPath $lockFile) -or (Test-Path -LiteralPath $runtimeFile)) { throw 'Could not stop the outdated Yingku service in time. Wait a few seconds or run stop-cmd first, then start again.' }
        Write-Output "$why. Restarting Yingku..."
    }
    $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $nodeCommand) { throw 'Node.js 24.15 or later is required. See README.md.' }
    & $nodeCommand.Source -e "const p=process.versions.node.split('.').map(Number);if(p[0]<24||(p[0]===24&&p[1]<15))process.exit(1)"
    if ($LASTEXITCODE -ne 0) { throw 'Please upgrade Node.js to version 24.15 or later.' }
    New-Item -ItemType Directory -Path $dataRoot -Force | Out-Null
    $serviceArgs = @('--max-old-space-size=256', 'src/main.mjs')
    if ($Lan) { $serviceArgs += '--lan' }
    $serviceProcess = Start-Process -FilePath $nodeCommand.Source -ArgumentList $serviceArgs -WorkingDirectory $appRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $dataRoot 'service.log') -RedirectStandardError $errLog -PassThru
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        Start-Sleep -Milliseconds 150
        $health = Get-LibraryHealth
        if ($health -and $health.app -eq 'local-video-library' -and (Test-Path -LiteralPath $runtimeFile)) {
            $runtimeInfo = Get-Content -LiteralPath $runtimeFile -Raw | ConvertFrom-Json
            if ($runtimeInfo.instance -eq $health.instance) {
                if (-not $NoBrowser) { Start-Process $localUrl }
                Write-Output "Yingku started: $localUrl"
                if ($Lan) {
                    for ($wait = 0; $wait -lt 25 -and -not (Test-Path -LiteralPath (Join-Path $dataRoot 'lan-access.txt')); $wait++) { Start-Sleep -Milliseconds 100 }
                    Show-LanInfo
                }
                exit 0
            }
        }
        if ($serviceProcess.HasExited) { break }
    }
    $detail = ''
    if (Test-Path -LiteralPath $errLog) {
        try {
            $lines = @(Get-Content -LiteralPath $errLog -Encoding UTF8 | Where-Object { $_.Trim() -ne '' } | Select-Object -Last 10)
            if ($lines.Count -gt 0) { $detail = "`n" + ($lines -join "`n") }
        } catch {}
    }
    throw "Startup failed. See data/service-error.log for details.$detail"
} catch {
    Write-Error $_.Exception.Message -ErrorAction Continue
    exit 1
}
