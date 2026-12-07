$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$credDir  = Join-Path $env:LOCALAPPDATA 'HybridDesktopQA'

foreach ($acct in 'A', 'B') {
    $path = Join-Path $credDir "cred_$acct.xml"
    if (-not (Test-Path $path)) {
        throw "Missing DPAPI credential file for Account $acct at $path. Create via Get-Credential | Export-Clixml."
    }
    $pw = (Import-Clixml $path).GetNetworkCredential().Password
    if ([string]::IsNullOrEmpty($pw)) {
        throw "Credential for Account $acct is empty."
    }
    Set-Item -Path "Env:QA_PASSWORD_$acct" -Value $pw
    Remove-Variable pw
}

$code = 0
Push-Location $repoRoot
try {
    & (Join-Path $PSScriptRoot 'run-suite.ps1') @args
    $code = $LASTEXITCODE
}
finally {
    Pop-Location
    Remove-Item Env:QA_PASSWORD_A, Env:QA_PASSWORD_B -ErrorAction SilentlyContinue
}
exit $code
