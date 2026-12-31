$ErrorActionPreference = 'Stop'
$relayHome = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CodexRelay'
$exe = Join-Path $relayHome 'CodexRelay.exe'
$settingsPath = Join-Path $relayHome 'settings.json'
$links = @(
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'Codex Relay.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Startup')) 'Codex Relay.lnk')
)
function Get-RelayProcess {
  Get-Process -Name 'CodexRelay','RelayWatch' -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $exe -or $_.Path -eq (Join-Path $relayHome 'RelayWatch.exe') }
}
function Assert-RelayFolder([string]$Folder) {
  if ([IO.Path]::GetFileName($Folder) -ne 'CodexRelay') {throw 'Unexpected installation folder.'}
  foreach($part in @($Folder,(Join-Path $Folder 'bin'),(Join-Path $Folder 'src'),(Join-Path $Folder 'src\ws'),(Join-Path $Folder 'src\ws\lib'))) {
    if ((Test-Path -LiteralPath $part) -and
        ((Get-Item -LiteralPath $part -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'Unexpected linked folder.'
    }
  }
}
function Restore-RelayEntry {
  Assert-RelayFolder $relayHome
  if (!(Test-Path -LiteralPath $settingsPath -PathType Leaf)) {throw 'Relay settings not found.'}
  $restore=Start-Process -FilePath $exe -ArgumentList '--detach' -WindowStyle Hidden -PassThru -Wait
  if ($restore.ExitCode -ne 0) {throw 'Could not safely remove the local endpoint.'}
}
function Remove-RelayShortcuts([string[]]$Paths,[string]$Target) {
  $shell=New-Object -ComObject WScript.Shell
  foreach ($path in $Paths) {
    if ((Test-Path -LiteralPath $path) -and $shell.CreateShortcut($path).TargetPath -eq $Target) {
      Remove-Item -LiteralPath $path
    }
  }
}
function Remove-RelayFiles([string]$Folder) {
  Assert-RelayFolder $Folder
  # Only files installed by Relay. Leave unrelated files, including user backups, in place.
  foreach($relative in @('bin\node.exe','bin\Node-LICENSE.txt','bin\TOML-LICENSE.txt',
      'src\toml.cjs','src\protocol.mjs','src\quota.mjs','src\account-models.json','src\relay.mjs','src\transport.mjs',
      'src\worker.mjs','src\discover.mjs','src\availability.mjs','src\catalog.mjs','src\responses-ws.mjs','src\history.mjs','runtime.json','resume-on-start','models-only',
      'src\ws\index.js','src\ws\LICENSE','src\ws\lib\buffer-util.js','src\ws\lib\constants.js','src\ws\lib\event-target.js',
      'src\ws\lib\extension.js','src\ws\lib\limiter.js','src\ws\lib\permessage-deflate.js','src\ws\lib\receiver.js',
      'src\ws\lib\sender.js','src\ws\lib\stream.js','src\ws\lib\subprotocol.js','src\ws\lib\validation.js',
      'src\ws\lib\websocket-server.js','src\ws\lib\websocket.js',
      'Relay.2.ico','Restore.ps1','CodexRelay.exe','RelayWatch.exe','follow-next','settings.json','update.json','Bridge.ps1','Uninstall.ps1')) {
    $file=Join-Path $Folder $relative
    if(Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file }
  }
  Get-ChildItem -LiteralPath $Folder -File -Filter 'update-*.exe' |
    Where-Object { $_.Name -cmatch '^update-[0-9a-f]{32}\.exe$' } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName }
  foreach($dir in @((Join-Path $Folder 'bin'),(Join-Path $Folder 'src\ws\lib'),(Join-Path $Folder 'src\ws'),(Join-Path $Folder 'src'),$Folder)) {
    if ((Test-Path -LiteralPath $dir -PathType Container) -and !(Get-ChildItem -LiteralPath $dir -Force)) {
      [IO.Directory]::Delete($dir,$false)
    }
  }
}
