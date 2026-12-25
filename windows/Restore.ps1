[CmdletBinding()]
param([switch]$Stop)
. (Join-Path $PSScriptRoot 'Bridge.ps1')
Restore-RelayEntry
Write-Output 'Removed Relay endpoint and startup shortcuts. Kept user settings. Cached conversations stay connected until Codex exits.'
