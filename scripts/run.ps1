<#
.SYNOPSIS
  Starts the karaoke app. Stop it with Ctrl+C.

.DESCRIPTION
  Starts the server, which prints the address of the karaoke screen
  (http://localhost:8080/) and the links for phones.

  The first time, Windows may ask whether Python may communicate on your networks.
  Phones can only connect if you tick "Private networks" and choose "Allow access".

.PARAMETER LocalOnly
  Listen on this computer only. No phones can connect and Windows asks nothing.
  Useful for trying the karaoke screen on its own.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\run.ps1
#>
param(
    [switch]$LocalOnly,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ServerArgs
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

if (-not (Get-Command "uv" -ErrorAction SilentlyContinue)) {
    throw "'uv' was not found. Run scripts\setup.ps1 first."
}
foreach ($page in @("player", "mobile")) {
    if (-not (Test-Path "$root\web\$page\dist\index.html")) {
        Write-Host "The $page page has not been built yet. Run scripts\setup.ps1 first." -ForegroundColor Yellow
    }
}

if ($LocalOnly) {
    $env:KARAOKE_BIND_HOST = "127.0.0.1"
    Write-Host "Local-only mode: phones cannot connect." -ForegroundColor Yellow
}

uv run --project "$root\server" python -m karaoke_server @ServerArgs
exit $LASTEXITCODE
