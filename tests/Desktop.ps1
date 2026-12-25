param([Parameter(Mandatory=$true)][string]$TestDirectory)
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$base=(Resolve-Path -LiteralPath $TestDirectory).Path
if (Get-ChildItem -LiteralPath $base -Force) {throw 'Test folder must be empty'}
$compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$exe=Join-Path $base 'TestHost.exe'
& $compiler /nologo /optimize+ /codepage:65001 /target:exe /main:CodexRelay.DesktopTest "/out:$exe" (Join-Path $PSScriptRoot 'DesktopHost.cs') (Join-Path $root 'windows\Host.cs') (Join-Path $root 'windows\Entry.cs') (Join-Path $root 'windows\Gateway.cs') (Join-Path $root 'windows\ShellIcons.cs') (Join-Path $root 'windows\Models.cs')
if($LASTEXITCODE){throw 'Desktop test compilation failed'}
$src=Join-Path $base 'src'
[void](New-Item -ItemType Directory -Path $src)
Get-ChildItem -LiteralPath (Join-Path $root 'src') -Filter '*.mjs' | Copy-Item -Destination $src
Copy-Item -LiteralPath (Join-Path $root 'node_modules\smol-toml\dist\index.cjs') -Destination (Join-Path $src 'toml.cjs')
$socket=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$socket.Start();$port=$socket.LocalEndpoint.Port;$socket.Stop()
$cfg=@{node=(Get-Command node.exe).Source;executable=$exe;prefix='/0123456789abcdef0123456789abcdef/codex';mode='auto';providers=@();port=$port}
[IO.File]::WriteAllText((Join-Path $base 'settings.json'),($cfg|ConvertTo-Json))
$env:CODEX_HOME=$base
& $exe
if($LASTEXITCODE){throw 'Desktop tests failed'}

$sortTest=Join-Path $base 'PriorityTest.exe'
$wpf=Join-Path (Split-Path -Parent $compiler) 'WPF'
& $compiler /nologo /optimize+ /codepage:65001 /target:exe /main:CodexRelay.PriorityTest "/out:$sortTest" `
  "/r:$wpf\WindowsBase.dll" "/r:$wpf\PresentationFramework.dll" "/r:$wpf\PresentationCore.dll" /r:System.Xaml.dll `
  (Join-Path $root 'windows\Ui.cs') (Join-Path $root 'windows\Reorder.cs') (Join-Path $root 'windows\ShellIcons.cs') (Join-Path $root 'windows\Models.cs') (Join-Path $PSScriptRoot 'PriorityTest.cs')
if($LASTEXITCODE){throw 'Priority test compilation failed'}
& $sortTest
if($LASTEXITCODE){throw 'Priority tests failed'}
