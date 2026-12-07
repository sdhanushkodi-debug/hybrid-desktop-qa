param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$RunnerArgs
)

$ErrorActionPreference = 'Stop'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot  = Split-Path -Parent $ScriptDir
$RunnerJs  = Join-Path $RepoRoot 'src\runner.js'

if (-not $env:QA_PASSWORD_A -or -not $env:QA_PASSWORD_B) {
  Write-Error "Missing required environment variables: QA_PASSWORD_A and/or QA_PASSWORD_B. Run scripts\run-with-credentials.ps1 or set them in process env."
  exit 2
}

& node $RunnerJs @RunnerArgs
exit $LASTEXITCODE
