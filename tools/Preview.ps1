$ErrorActionPreference='Stop'
$project=Split-Path -Parent $PSScriptRoot
Push-Location $project
try {
  . (Join-Path $project 'windows\Build.ps1')
  & $compiler "/out:$build\Preview.exe" '/main:CodexRelay.Preview' '/define:PREVIEW_SETUP' @arguments 'windows\Transfer.cs' 'windows\Deployment.cs' 'build\Manifest.cs' 'tools\Preview.cs'
  if($LASTEXITCODE){throw 'Preview compile failed'}
  $env:RELAY_DEMO_API_KEY='demo-only'
  Copy-Item -LiteralPath "$build\Relay.ico" -Destination "$build\Relay.2.ico"
  $proc=Start-Process -FilePath "$build\Preview.exe" -WorkingDirectory $project -WindowStyle Hidden -PassThru
  if(!$proc.WaitForExit(12000)) {throw 'Preview did not finish'}
  if ($proc.ExitCode) {throw 'Preview failed'}
} finally { Pop-Location }
