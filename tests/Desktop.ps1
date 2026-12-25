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
import {writeFileSync} from 'node:fs'
import {readBody} from './protocol.mjs'
export function deliveryError(){return {unsent:false,reason:'network'}}
export function transport(){
  return async req=>{
    const bytes=Buffer.isBuffer(req.body)?req.body:await readBody(req.body)
    if(bytes.includes('test-slow-response')){
      writeFileSync('in-flight','1')
      await new Promise(resolve=>setTimeout(resolve,450))
    }
    return {status:200,headers:{'content-type':'application/json'},
      stream:Readable.from([Buffer.from(JSON.stringify({output:[new URL(req.url).hostname]}))])}
  }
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

# Exercise the actual entry point with a private event namespace, fake login
# client and the in-memory transport from above. Do not touch the installed app.
$app=Join-Path $base 'CodexRelay.exe'
& $compiler /main:CodexRelay.Program /target:winexe "/out:$app" @arguments
if($LASTEXITCODE){throw 'Controller compilation failed'}
$file=Join-Path $base 'config.toml'
$status=Join-Path $base 'runtime.json'
$settings=Join-Path $base 'settings.json'
$cfg.configPath=$file
[IO.File]::WriteAllText($settings,($cfg|ConvertTo-Json))
$foreign="model_provider = 'north'"+[Environment]::NewLine
[IO.File]::WriteAllText($file,$foreign)
[IO.File]::WriteAllText((Join-Path $base 'resume-on-start'),'legacy')
$log=Join-Path $base 'login-count'
$before=[IO.File]::ReadAllText($log)
$startup=Start-Process -FilePath $app -ArgumentList '--startup' -WindowStyle Hidden -WorkingDirectory $base -PassThru
if(!$startup.WaitForExit(4000) -or $startup.ExitCode -ne 0 -or (Test-Path -LiteralPath $status) -or
    [IO.File]::ReadAllText($file) -cne $foreign -or [IO.File]::ReadAllText($log) -cne $before) {
  throw 'A direct native provider unexpectedly started Relay'
}
'OK  startup with legacy resume marker leaves native provider untouched'
$original="model_provider = 'openai'"+[Environment]::NewLine
[IO.File]::WriteAllText($file,$original)
$controller=Start-Process -FilePath $app -ArgumentList '--connect' -WindowStyle Hidden -WorkingDirectory $base -PassThru
try {
  $ready=$false
  for ($i=0;$i -lt 100 -and !$controller.HasExited;$i++){
    try {
      $stream=[IO.File]::Open($status,'Open','Read',([IO.FileShare]::Read -bor [IO.FileShare]::Delete))
      try {$state=([IO.StreamReader]::new($stream)).ReadToEnd() | ConvertFrom-Json} finally {$stream.Dispose()}
      if($state.ready -and $state.login -eq 'chatgpt'){$ready=$true;break}
    } catch [IO.FileNotFoundException] { } # First publish or an atomic replacement.
    Start-Sleep -Milliseconds 75
  }
  if(!$ready -or ![IO.File]::ReadAllText($file).StartsWith('openai_base_url')){throw 'Explicit connection failed'}
  $scope='Local\CodexRelay.Test.'+[IO.Path]::GetFileName($base)
  $event=[Threading.EventWaitHandle]::OpenExisting($scope+'.retire')
  try {[void]$event.Set()}finally{$event.Dispose()}
  if(!$controller.WaitForExit(6000) -or $controller.ExitCode -ne 0 -or (Test-Path -LiteralPath $status) -or
    [IO.File]::ReadAllText($file) -cne $original){throw 'Panel exit notification did not restore direct access'}
  'OK  explicit connect and panel exit finish without waiting for the desktop to exit'
} finally {
  if(!$controller.HasExited){$controller.Kill();[void]$controller.WaitForExit(3500)}
  $controller.Dispose()
}
