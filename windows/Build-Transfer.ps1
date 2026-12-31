$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$build=Join-Path $root 'build'
$dist=Join-Path $root 'dist'
[void](New-Item -ItemType Directory -Path $dist -Force)
[void](New-Item -ItemType Directory -Path (Join-Path $build 'licenses') -Force)
$node=(Get-Command node.exe).Source
if ((Get-FileHash -LiteralPath $node).Hash -ne 'B3094D0B49F9AD602262A9921551737BB97637C05DD357A06AE98188D7290AA3') {
  $node=Join-Path $build 'node.exe'
  if (!(Test-Path -LiteralPath $node)) {
    Invoke-WebRequest -Uri 'https://nodejs.org/dist/v24.16.0/win-x64/node.exe' -OutFile $node -UseBasicParsing
  }
}
if ((Get-FileHash -LiteralPath $node).Hash -ne 'B3094D0B49F9AD602262A9921551737BB97637C05DD357A06AE98188D7290AA3' -or
    (Get-AuthenticodeSignature -LiteralPath $node).Status -ne 'Valid') {throw 'Expected signed Node.js 24.16.0 Windows x64 binary.'}
$license=Join-Path $build 'licenses\Node-LICENSE.txt'
if (!(Test-Path -LiteralPath $license)) {
  Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/nodejs/node/v24.16.0/LICENSE' -OutFile $license -UseBasicParsing
}
if ((Get-FileHash -LiteralPath $license).Hash -ne '4573185D56580DA2B890BA34A85A409257640F1C5632EADE4300137266194D18') {throw 'Incorrect Node license'}
. (Join-Path $PSScriptRoot 'Build.ps1')
$files=[ordered]@{
  'CodexRelay.exe'=(Join-Path $build 'CodexRelay.exe')
  'RelayWatch.exe'=(Join-Path $build 'RelayWatch.exe')
  'Relay.2.ico'=(Join-Path $build 'Relay.ico')
  'Uninstall.ps1'=(Join-Path $PSScriptRoot 'Uninstall.ps1')
  'bin\node.exe'=$node
  'bin\Node-LICENSE.txt'=$license
  'bin\TOML-LICENSE.txt'=(Join-Path $root 'node_modules\smol-toml\LICENSE')
  'src\toml.cjs'=(Join-Path $root 'node_modules\smol-toml\dist\index.cjs')
  'src\account-models.json'=(Join-Path $root 'src\account-models.json')
  'Bridge.ps1'=(Join-Path $PSScriptRoot 'Bridge.ps1')
  'Restore.ps1'=(Join-Path $PSScriptRoot 'Restore.ps1')
}
foreach ($module in @('protocol','quota','relay','transport','worker','discover','availability','catalog','responses-ws','history')) {
  $files["src\$module.mjs"]=Join-Path $root "src\$module.mjs"
}
foreach ($name in @('LICENSE','index.js') + (Get-ChildItem "$root\node_modules\ws\lib\*.js" | ForEach-Object {"lib\$($_.Name)"})) {
  $files["src\ws\$name"]=Join-Path $root "node_modules\ws\$name"
}
$manifest=Join-Path $build 'Manifest.cs'
$code=@('using System.Collections.Generic; namespace CodexRelay { static class Package {',
  'public static readonly Dictionary<string,string> Files=new Dictionary<string,string> {')
foreach($entry in $files.GetEnumerator()){
  $code+=' { @"'+$entry.Key+'", "'+(Get-FileHash -LiteralPath $entry.Value).Hash+'" },'
}
$code+='}; } }'
[System.IO.File]::WriteAllLines($manifest,[string[]]$code)
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$draft=Join-Path $build 'Payload.zip'
if(Test-Path -LiteralPath $draft){[IO.File]::Delete($draft)}
$archive=[IO.Compression.ZipFile]::Open($draft,[IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($entry in $files.GetEnumerator()) {
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,$entry.Value,$entry.Key.Replace('\','/'))
  }
} finally {$archive.Dispose()}
$setup=Join-Path $dist 'CodexRelay-Setup-x64.exe'
$setupArgs=$common+@('windows\Deployment.cs','windows\Transfer.cs',$manifest)
Push-Location $root
try {
  & $compiler "/out:$setup" '/main:CodexRelay.TransferSetup' "/resource:$draft,Payload.zip" @setupArgs
  if ($LASTEXITCODE) {throw 'Installer compile failed'}
  [IO.File]::WriteAllText("$setup.sha256", (Get-FileHash -LiteralPath $setup).Hash.ToLowerInvariant()+'  '+[IO.Path]::GetFileName($setup)+[char]10)
} finally { Pop-Location }
Get-Item -LiteralPath $setup | Select-Object FullName,Length
