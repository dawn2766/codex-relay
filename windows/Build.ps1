$ErrorActionPreference='Stop'
$project=Split-Path -Parent $PSScriptRoot
$build=Join-Path $project 'build'
[void](New-Item -ItemType Directory -Path $build -Force)
$compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$wpf=Join-Path (Split-Path -Parent $compiler) 'WPF'
Push-Location $project
try {
  & node tools/artwork.mjs
  if($LASTEXITCODE){throw 'Run npm ci first.'}
  $common=@('/nologo','/platform:x64','/target:winexe','/codepage:65001','/optimize+',
    "/win32icon:$build\Relay.ico","/resource:$project\assets\relay.png,Mark.png",
    "/r:$wpf\WindowsBase.dll","/r:$wpf\PresentationFramework.dll","/r:$wpf\PresentationCore.dll",
    '/r:System.Xaml.dll','/r:System.IO.Compression.dll','/r:Microsoft.CSharp.dll','windows\Models.cs','windows\Entry.cs','windows\ShellIcons.cs','windows\Ui.cs','windows\Providers.cs')
  $common+='windows\Follow.cs'
  $arguments=$common+@('windows\Host.cs','windows\Gateway.cs','windows\Dashboard.cs','windows\Reorder.cs','windows\Updates.cs','windows\UpdateDialog.cs','windows\SiteModels.cs','windows\ConnectionDialog.cs')
  & $compiler "/out:$build\CodexRelay.exe" @arguments
  if($LASTEXITCODE){throw 'Tray compilation failed'}
  & $compiler '/nologo' '/platform:x64' '/target:winexe' '/codepage:65001' '/optimize+' '/define:WATCHER' "/out:$build\RelayWatch.exe" 'windows\Follow.cs'
  if($LASTEXITCODE){throw 'Follow helper compilation failed'}
} finally {Pop-Location}
