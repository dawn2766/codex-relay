[CmdletBinding()]
param([switch]$Stop)
. (Join-Path $PSScriptRoot 'Bridge.ps1')
Restore-RelayEntry
Write-Output 'Removed Relay endpoint and shortcuts. Kept user settings. Reload conversations that still use the old endpoint.'
