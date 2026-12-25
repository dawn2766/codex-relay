[CmdletBinding()]
param([switch]$Stop)
. (Join-Path $PSScriptRoot 'Bridge.ps1')
Restore-RelayEntry
Write-Output 'Removed Relay endpoint. Kept settings and shortcuts. Reload conversations that still use the old endpoint.'
