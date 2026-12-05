<#
.SYNOPSIS
  Updates yt-dlp, the part that downloads from YouTube.

.DESCRIPTION
  YouTube changes often. When pasted links stop working ("This video can't be downloaded"),
  run this. It only touches the light pipeline environment, never the AI environments.

  Before trusting a new release, check on pypi.org that the yt-dlp file page shows it as
  published from the yt-dlp/yt-dlp GitHub repository ("Provenance").

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\update-ytdlp.ps1
#>
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

Push-Location "$root\pipeline"
try {
    Write-Host "Current version:"
    uv run python -m yt_dlp --version

    uv lock --upgrade-package yt-dlp --upgrade-package yt-dlp-ejs
    if ($LASTEXITCODE -ne 0) {
        throw "Could not update. If pipeline\pyproject.toml pins an exact yt-dlp version, raise that pin first."
    }
    uv sync
    if ($LASTEXITCODE -ne 0) { throw "uv sync failed." }

    Write-Host "Now installed:"
    uv run python -m yt_dlp --version
}
finally {
    Pop-Location
}
