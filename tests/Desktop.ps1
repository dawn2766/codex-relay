param([Parameter(Mandatory=$true)][string]$TestDirectory)
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$base=(Resolve-Path -LiteralPath $TestDirectory).Path
if (Get-ChildItem -LiteralPath $base -Force) {throw 'Test folder must be empty'}
$compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$wpf=Join-Path (Split-Path -Parent $compiler) 'WPF'
$arguments=@('/nologo','/define:RELAY_TEST','/optimize+','/codepage:65001','/target:exe',
  "/r:$wpf\WindowsBase.dll","/r:$wpf\PresentationFramework.dll","/r:$wpf\PresentationCore.dll",'/r:System.Xaml.dll',
  "/resource:$root\assets\relay.png,Mark.png")
foreach($class in 'Host','Entry','Gateway','ShellIcons','Models','Ui','Reorder','Providers','Dashboard') {
  $arguments+=Join-Path $root "windows\$class.cs"
}
$exe=Join-Path $base 'TestHost.exe'
& $compiler /main:CodexRelay.DesktopTest "/out:$exe" @arguments (Join-Path $PSScriptRoot 'DesktopHost.cs') (Join-Path $PSScriptRoot 'ModeTest.cs')
if($LASTEXITCODE){throw 'Desktop test compilation failed'}
$src=Join-Path $base 'src'
[void](New-Item -ItemType Directory -Path $src)
Get-ChildItem -LiteralPath (Join-Path $root 'src') -Filter '*.mjs' | Copy-Item -Destination $src
# The running controller, panel and worker use their real IPC. Substitute only
# the remote transport so a request can never leave this fixture.
[IO.File]::WriteAllText((Join-Path $src 'transport.mjs'),@'
import {Readable} from 'node:stream'
export function deliveryError(){return {unsent:false,reason:'network'}}
export function transport(){
  return async req=>({
    status:200,headers:{'content-type':'application/json'},
    stream:Readable.from([Buffer.from(JSON.stringify(new URL(req.url).hostname))])
  })
}
'@)
Copy-Item -LiteralPath (Join-Path $root 'node_modules\smol-toml\dist\index.cjs') -Destination (Join-Path $src 'toml.cjs')
$socket=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$socket.Start();$port=$socket.LocalEndpoint.Port;$socket.Stop()
$cfg=@{node=(Get-Command node.exe).Source;executable=$exe;prefix='/0123456789abcdef0123456789abcdef/codex';mode='auto';providers=@();port=$port}
[IO.File]::WriteAllText((Join-Path $base 'settings.json'),($cfg|ConvertTo-Json))
$env:CODEX_HOME=$base
& $exe
if($LASTEXITCODE){throw 'Desktop tests failed'}

$sortTest=Join-Path $base 'PriorityTest.exe'
& $compiler /main:CodexRelay.PriorityTest "/out:$sortTest" @arguments (Join-Path $PSScriptRoot 'PriorityTest.cs')
if($LASTEXITCODE){throw 'Priority test compilation failed'}
& $sortTest
if($LASTEXITCODE){throw 'Priority tests failed'}
