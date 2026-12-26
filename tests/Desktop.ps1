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
foreach($class in 'Host','Entry','Gateway','ShellIcons','Models','Ui','Reorder','Providers','Dashboard','Follow') {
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
$cfg.quotaAlerts=$false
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
$scope='Local\CodexRelay.Test.'+[IO.Path]::GetFileName($base)
function Test-StartupFailure([string]$Label,[hashtable]$FixtureSettings,[string]$Before,[string]$Expected) {
  [IO.File]::WriteAllText($settings,($FixtureSettings|ConvertTo-Json -Depth 4))
  [IO.File]::WriteAllText($file,$Before)
  $proc=Start-Process -FilePath $app -ArgumentList '--startup' -WindowStyle Hidden -WorkingDirectory $base -PassThru
  try {
    if(!$proc.WaitForExit(5000) -or $proc.ExitCode -ne 2 -or (Test-Path -LiteralPath $status) -or
       [IO.File]::ReadAllText($file) -cne $Expected){throw "Startup recovery failed: $Label"}
    "OK  startup recovery: $Label"
  } finally {
    if(!$proc.HasExited){$proc.Kill();[void]$proc.WaitForExit(2500)}
    $proc.Dispose()
  }
}
$blocked=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,$port)
$blocked.ExclusiveAddressUse=$true
$blocked.Start()
try {
  $owned="openai_base_url = 'http://127.0.0.1:$port$($cfg.prefix)'"+[Environment]::NewLine+$original
  Test-StartupFailure 'busy gateway port' $cfg $owned $original
  $broken=$cfg.Clone()
  $broken.node=Join-Path $base 'missing-runtime.exe'
  Test-StartupFailure 'missing runtime' $broken $owned $original
  $broken=$cfg.Clone()
  $broken.providers=@(@{id='broken';baseUrl=''})
  Test-StartupFailure 'invalid station' $broken $owned $original
  $other="openai_base_url = 'https://example.org/v1'"+[Environment]::NewLine+$original
  Test-StartupFailure 'custom endpoint is untouched' $broken $other $other
  $env:CODEX_HOME=Join-Path $base 'another-home'
  try {Test-StartupFailure 'changed Codex home' $broken $owned $owned}finally{$env:CODEX_HOME=$base}
  $setup=[Threading.Mutex]::new($false,$scope+'.Setup')
  try {Test-StartupFailure 'setup owns rollback' $broken $owned $owned}finally{$setup.Dispose()}
} finally {
  $blocked.Stop()
  [IO.File]::WriteAllText($settings,($cfg|ConvertTo-Json))
}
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
  $event=[Threading.EventWaitHandle]::OpenExisting($scope+'.retire')
  try {[void]$event.Set()}finally{$event.Dispose()}
  if(!$controller.WaitForExit(6000) -or $controller.ExitCode -ne 0 -or (Test-Path -LiteralPath $status) -or
    [IO.File]::ReadAllText($file) -cne $original){throw 'Panel exit notification did not restore direct access'}
  'OK  explicit connect and panel exit finish without waiting for the desktop to exit'
} finally {
  if(!$controller.HasExited){$controller.Kill();[void]$controller.WaitForExit(3500)}
  $controller.Dispose()
}

# Two independent executable paths, the same desktop detection and wait
# process as the release. Never match or terminate the user's desktop.
$fixture=Join-Path $base 'RelayFixture.exe'
$watch=Join-Path $base 'RelayWatch.exe'
$marker=Join-Path $base 'follow-next'
$stub=Join-Path $base 'Fixture.cs'
[IO.File]::WriteAllText($stub,'class Fixture { static void Main() { System.Threading.Thread.Sleep(70000); } }')
& $compiler /nologo /target:winexe "/out:$fixture" $stub
if($LASTEXITCODE){throw 'Fixture compilation failed'}
& $compiler /nologo /target:winexe /define:WATCHER,RELAY_TEST "/out:$watch" (Join-Path $root 'windows\Follow.cs')
if($LASTEXITCODE){throw 'Watcher compilation failed'}
function Get-TestRelayProcess([string]$File) {
  Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($File)) -ErrorAction SilentlyContinue |
    Where-Object {$_.Path -eq $File}
}
function Wait-TestState([scriptblock]$Predicate,[string]$Label) {
  $time=[Diagnostics.Stopwatch]::StartNew()
  do {
    try {if (& $Predicate) {"OK  $Label ($($time.ElapsedMilliseconds) ms)";return}} catch [IO.IOException] {}
    Start-Sleep -Milliseconds 60
  }while($time.ElapsedMilliseconds -lt 10000)
  throw "Timeout waiting for $Label"
}
function Test-Connected {
  if(!(Test-Path -LiteralPath $status)){return $false}
  $stream=[IO.File]::Open($status,'Open','Read',([IO.FileShare]::Read -bor [IO.FileShare]::Delete))
  try {$info=([IO.StreamReader]::new($stream)).ReadToEnd() | ConvertFrom-Json} finally {$stream.Dispose()}
  return $info.ready -and $info.login -eq 'chatgpt' -and !$info.detached -and
    [IO.File]::ReadAllText($file).StartsWith('openai_base_url') -and !(Get-TestRelayProcess $watch)
}
function Test-Waiting {
  return (Test-Path -LiteralPath $marker) -and (Get-TestRelayProcess $watch) -and !(Get-TestRelayProcess $app) -and
    !(Test-Path -LiteralPath $status) -and [IO.File]::ReadAllText($file) -ceq $original -and
    !([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $port)
}
function Start-TestDesktop {
  Start-Process -FilePath $fixture -WorkingDirectory $base -WindowStyle Hidden -PassThru
}
function Invoke-TestRelay([string]$Argument) {
  $proc=Start-Process -FilePath $app -ArgumentList $Argument -WorkingDirectory $base -WindowStyle Hidden -PassThru
  if(!$proc.WaitForExit(5000) -or $proc.ExitCode -ne 0){throw "Failed $Argument"}
  $proc.Dispose()
}
try {
  $desktop=Start-TestDesktop
  Invoke-TestRelay '--follow-next'
  Wait-TestState {Test-Waiting} 'explicit follow waits without opening a socket or taking over this desktop'
  Start-Sleep -Milliseconds 1300
  if(!(Test-Waiting)){throw 'Current desktop was reattached'}
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  $desktop=Start-TestDesktop
  Wait-TestState {Test-Connected} 'new desktop starts the tray, gateway and worker'
  $controller=Get-TestRelayProcess $app
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  Start-Sleep -Milliseconds 1200
  $desktop=Start-TestDesktop
  Start-Sleep -Milliseconds 2000
  if($controller.HasExited -or !(Test-Connected)){throw 'Quick desktop restart interrupted the gateway'}
  $event=[Threading.EventWaitHandle]::OpenExisting($scope+'.pause')
  try {[void]$event.Set()}finally{$event.Dispose()}
  Wait-TestState {Test-Waiting} 'quit with follow restores direct and stops the running relay'
  Start-Sleep -Milliseconds 1400
  if(!(Test-Waiting)){throw 'Manual quit was undone'}
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  $desktop=Start-TestDesktop
  Wait-TestState {Test-Connected} 'restarting after manual quit reconnects automatically'
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  Wait-TestState {Test-Waiting} 'desktop exit closes gateway, worker and tray and restores config'
  $watcher=Get-TestRelayProcess $watch
  $watcher.Kill();[void]$watcher.WaitForExit(2500)
  Invoke-TestRelay '--startup'
  Wait-TestState {Test-Waiting} 'Windows login resumes an armed watcher without starting the gateway'
  [IO.File]::WriteAllText($file,$foreign)
  $before=[IO.File]::ReadAllText($log)
  $desktop=Start-TestDesktop
  Wait-TestState {!(Test-Path -LiteralPath $marker) -and !(Get-TestRelayProcess $watch) -and !(Get-TestRelayProcess $app)} 'native provider prevents automatic attachment'
  if([IO.File]::ReadAllText($file) -cne $foreign -or [IO.File]::ReadAllText($log) -cne $before){throw 'Native provider was touched'}
  [IO.File]::WriteAllText($file,$original)
  Invoke-TestRelay '--follow-next'
  Invoke-TestRelay '--detach'
  Wait-TestState {!(Test-Path -LiteralPath $marker) -and !(Get-TestRelayProcess $watch)} 'permanent disconnect also stops waiting'
  # A damaged installation must still restore the original endpoint.
  [IO.File]::Move($watch,$watch+'.missing')
  $controller=Start-Process -FilePath $app -ArgumentList '--connect' -WorkingDirectory $base -WindowStyle Hidden -PassThru
  Wait-TestState {Test-Connected} 'explicit connection works without a wait helper'
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  Wait-TestState {$controller.HasExited -and !(Test-Path -LiteralPath $status) -and
    !(Test-Path -LiteralPath $marker) -and [IO.File]::ReadAllText($file) -ceq $original} 'missing wait helper does not block direct recovery'
  # Simulate a confirmed Windows session end in resident mode. Until the
  # startup link actually runs, no endpoint can point to a sleeping gateway.
  $cfg.alwaysOn=$true
  [IO.File]::WriteAllText($settings,($cfg|ConvertTo-Json))
  [IO.File]::WriteAllText($marker,'-1')
  $controller=Start-Process -FilePath $app -ArgumentList '--startup' -WorkingDirectory $base -WindowStyle Hidden -PassThru
  Wait-TestState {(Test-Connected) -and !(Test-Path -LiteralPath $marker)} 'Windows login resumes resident gateway with no desktop open'
  $event=[Threading.EventWaitHandle]::OpenExisting($scope+'.pause')
  try {[void]$event.Set()}finally{$event.Dispose()}
  Wait-TestState {$controller.HasExited -and !(Test-Path -LiteralPath $marker) -and
    [IO.File]::ReadAllText($file) -ceq $original} 'explicit resident exit clears login intent'
  Invoke-TestRelay '--startup'
  if((Test-Path -LiteralPath $status) -or [IO.File]::ReadAllText($file) -cne $original){throw 'Explicit resident exit was undone'}
  [IO.File]::WriteAllText($marker,'-1')
  [IO.File]::WriteAllText($file,$foreign)
  $before=[IO.File]::ReadAllText($log)
  $controller=Start-Process -FilePath $app -ArgumentList '--startup' -WorkingDirectory $base -WindowStyle Hidden -PassThru
  Wait-TestState {$controller.HasExited -and !(Test-Path -LiteralPath $marker) -and
    [IO.File]::ReadAllText($file) -ceq $foreign -and [IO.File]::ReadAllText($log) -ceq $before} 'resident login preserves a new native provider without checking credentials'
}finally{
  foreach($path in @($fixture,$watch,$app)){
    foreach($process in (Get-TestRelayProcess $path)) {
      if(!$process.HasExited){$process.Kill();[void]$process.WaitForExit(2500)}
    }
  }
}
