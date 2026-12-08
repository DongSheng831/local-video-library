$ErrorActionPreference = 'Stop'
$appRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$runtimeFile = Join-Path $appRoot 'data/runtime.json'
try {
    if (-not (Test-Path -LiteralPath $runtimeFile)) { Write-Output 'Yingku is not running.'; exit 0 }
    $runtimeInfo = Get-Content -LiteralPath $runtimeFile -Raw | ConvertFrom-Json
    if ($runtimeInfo.origin -ne 'http://127.0.0.1:47821') { throw 'Invalid local address. No process was stopped.' }
    try { $health = Invoke-RestMethod -Uri "$($runtimeInfo.origin)/health" -TimeoutSec 2 } catch { Write-Output 'Yingku is not responding. No unrelated process was stopped.'; exit 1 }
    if ($health.app -ne 'local-video-library' -or $health.instance -ne $runtimeInfo.instance) { throw 'This port belongs to another program. No process was stopped.' }
    Invoke-RestMethod -Uri "$($runtimeInfo.origin)/internal/stop" -Method Post -Headers @{ 'x-local-stop-token' = $runtimeInfo.controlSecret } -TimeoutSec 5 | Out-Null
    for ($attempt=0; $attempt -lt 50; $attempt++) {
        if (-not (Test-Path -LiteralPath $runtimeFile)) { Write-Output 'Yingku stopped. Data is saved.'; exit 0 }
        Start-Sleep -Milliseconds 100
    }
    throw 'Shutdown is taking longer than expected. Wait before backing up data.'
} catch {
    Write-Error $_.Exception.Message -ErrorAction Continue
    exit 1
}
