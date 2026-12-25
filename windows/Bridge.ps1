$ErrorActionPreference = 'Stop'
$relayHome = Join-Path $env:LOCALAPPDATA 'CodexRelay'
$exe = Join-Path $relayHome 'CodexRelay.exe'
$settingsPath = Join-Path $relayHome 'settings.json'
$runtimePath = Join-Path $relayHome 'runtime.json'
$configRoot = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$configPath = Join-Path $configRoot 'config.toml'
$utf8 = [System.Text.UTF8Encoding]::new($false,$true)
$links = @(
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'Codex Relay.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Startup')) 'Codex Relay.lnk')
)
function Get-RelayUrl($cfg) {
  if ([int]$cfg.port -lt 1025 -or [int]$cfg.port -gt 65535 -or $cfg.prefix -cnotmatch '^/[0-9a-f]{32}/codex$') {throw 'Invalid relay settings.'}
  return "http://127.0.0.1:$($cfg.port)$($cfg.prefix)"
}
function Read-RelayFile([string]$Name) {
  return [System.IO.File]::ReadAllText($Name,$utf8)
}
function Write-RelayFile([string]$Name,[string]$Previous,[string]$Value) {
  $candidate = $Name + '.relay-' + [Guid]::NewGuid().ToString('N')
  try {
    [System.IO.File]::WriteAllText($candidate,$Value,$utf8)
    if ((Read-RelayFile $Name) -cne $Previous) { throw 'File changed during setup. Please try again.' }
    [System.IO.File]::Replace($candidate,$Name,[System.Management.Automation.Language.NullString]::Value)
  } finally {
    if (Test-Path -LiteralPath $candidate) {Remove-Item -LiteralPath $candidate}
  }
}
function Set-RelayEndpoint([bool]$Enabled) {
  $settings = (Read-RelayFile $settingsPath) | ConvertFrom-Json
  $expected = Get-RelayUrl $settings
  $before = Read-RelayFile $configPath
  $pattern = '(?m)^[ \t]*openai_base_url[ \t]*=[^\r\n]*(?:\r?\n|$)'
  $found = [regex]::Matches($before,$pattern)
  if ($found.Count -gt 1) {throw 'Multiple openai_base_url directives. Leaving the file intact.'}
  if ($found.Count -eq 1) {
    if ($found[0].Value.Trim() -notmatch ('^openai_base_url\s*=\s*["'']' + [regex]::Escape($expected) + '["'']\s*(#.*)?$')) {
      if ($Enabled) {throw 'An existing openai_base_url is already configured. No change made.'}
      return
    }
    if ($Enabled) {return}
    $after = [regex]::Replace($before,$pattern,'')
  } elseif ($Enabled) {
    $nl = if ($before.Contains("`r`n")) { "`r`n" } else { "`n" }
    $after = 'openai_base_url = "' + $expected + '"' + $nl + $before
  } else {return}
  Write-RelayFile $configPath $before $after
}
function Get-RelayProcess {
  Get-Process -Name 'CodexRelay' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }
}
function Stop-RelayTray {
  if (Get-RelayProcess) {
    Start-Process -FilePath $exe -ArgumentList '--stop' -WindowStyle Hidden -Wait
    for ($i=0; $i -lt 50 -and (Get-RelayProcess); $i++) { Start-Sleep -Milliseconds 200 }
    if (Get-RelayProcess) { throw 'The tray app is still running.' }
  }
}
