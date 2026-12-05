<#
.SYNOPSIS
  Installs everything the karaoke app needs on this computer. Safe to run again.

.DESCRIPTION
  1. Python environments for the server and the pipeline (about 8 GB the first time).
  2. A check that the graphics card setup is usable.
  3. The AI models (about 9 GB the first time, into data\models).
  4. The two web pages (karaoke screen and phone page).

  It installs nothing outside this project folder and changes no Windows settings.

.PARAMETER SkipModels
  Do not download the models now. They are then fetched the first time a song needs them.

.PARAMETER SkipPipeline
  Set up only the server and the web pages (no song processing).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1
#>
param(
    [switch]$SkipModels,
    [switch]$SkipPipeline
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

function Step([string]$text) {
    Write-Host ""
    Write-Host "== $text" -ForegroundColor Cyan
}

function Require([string]$name, [string]$hint) {
    if (-not (Get-Command $name -ErrorAction SilentlyContinue)) {
        throw "'$name' was not found. $hint"
    }
}

# Runs a program and stops the script if it reports failure.
function Run([string]$what, [scriptblock]$command) {
    & $command
    if ($LASTEXITCODE -ne 0) {
        throw "$what failed (exit code $LASTEXITCODE)."
    }
}

Step "Checking the tools this needs"
Require "uv" "Install it from https://docs.astral.sh/uv/ and open a new terminal."
Require "node" "Install Node.js 22 or newer and open a new terminal."
Require "npm" "It comes with Node.js."
Require "ffmpeg" "Install FFmpeg and make sure it is on PATH."
Write-Host "uv, node, npm and ffmpeg found."

Step "Server environment"
Run "Server setup" { uv sync --project "$root\server" }

if (-not $SkipPipeline) {
    Step "Pipeline environments (about 8 GB the first time, mostly PyTorch)"
    Run "Pipeline setup" { uv sync --project "$root\pipeline" }
    Run "Separation environment setup" { uv sync --project "$root\pipeline\envs\sep" }
    Run "Lyrics environment setup" { uv sync --project "$root\pipeline\envs\lyrics" }

    Step "Checking the graphics card setup"
    Run "The pipeline check (doctor)" { uv run --project "$root\pipeline" python -m karaoke_pipeline doctor }

    if (-not $SkipModels) {
        Step "Models (about 9 GB the first time)"
        Run "Model download" { uv run --project "$root\pipeline" python -m karaoke_pipeline fetch-models }
    }
}

foreach ($page in @("player", "mobile")) {
    Step "Building the $page page"
    Push-Location "$root\web\$page"
    try {
        Run "npm install for $page" { npm ci --no-fund --no-audit }
        Run "Build of $page" { npm run build }
    }
    finally {
        Pop-Location
    }
}

Write-Host ""
Write-Host "Setup finished. Start the app with:" -ForegroundColor Green
Write-Host "  powershell -ExecutionPolicy Bypass -File .\scripts\run.ps1"
