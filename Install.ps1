# Build from source. For an offline install use the executable in GitHub Releases.
$ErrorActionPreference='Stop'
Push-Location $PSScriptRoot
try {
  & npm.cmd ci --ignore-scripts --no-audit --no-fund
  if ($LASTEXITCODE){throw 'Cannot install build dependencies'}
  & node.exe --test 'tests/*.test.mjs'
  if ($LASTEXITCODE){throw 'Relay tests failed'}
  & (Join-Path $PSScriptRoot 'windows\Build-Transfer.ps1')
  Start-Process -FilePath (Join-Path $PSScriptRoot 'dist\CodexRelay-Setup-x64.exe')
} finally {Pop-Location}
