[CmdletBinding()]
param([switch]$Stop)
. (Join-Path $PSScriptRoot 'Bridge.ps1')
if (!(Test-Path -LiteralPath $settingsPath)) {throw 'Relay settings not found.'}
Set-RelayEndpoint $false
$shell = New-Object -ComObject WScript.Shell
foreach ($path in $links) {
  if ((Test-Path -LiteralPath $path) -and $shell.CreateShortcut($path).TargetPath -eq $exe) {
    Remove-Item -LiteralPath $path
  }
}
if ($Stop) {Stop-RelayTray}
elseif (Get-RelayProcess) {
  Start-Process -FilePath $exe -ArgumentList '--official' -WindowStyle Hidden -Wait
}
Write-Output 'Official endpoint restored. Startup shortcuts removed. Local settings preserved.'
