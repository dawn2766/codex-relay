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
foreach($class in 'Host','Entry','Gateway','ShellIcons','Models','Ui','Reorder','Providers','Dashboard','Follow','Launch') {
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
[IO.File]::WriteAllText($stub,@'
using System.IO;
using System.Threading;
class Fixture {
  static void Main(string[] args) {
    if(args.Length>0) {
      // Capture the endpoint at the very first desktop instruction, not
      // after the watcher or a test has had time to notice the process.
      string first=File.ReadAllText("config.toml");
      string state=File.Exists("runtime.json")?File.ReadAllText("runtime.json"):"{}";
      File.WriteAllText("at-launch",first+"\n"+state);
    }
    Thread.Sleep(120000);
  }
}
'@)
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
function Test-Waiting([string]$Expected=$original) {
  return (Test-Path -LiteralPath $marker) -and (Get-TestRelayProcess $watch) -and !(Get-TestRelayProcess $app) -and
    !(Test-Path -LiteralPath $status) -and [IO.File]::ReadAllText($file) -ceq $Expected -and
    !([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $port)
}
function Test-Standby {
  if(!(Test-Path -LiteralPath $status)){return $false}
  $idle=([IO.File]::ReadAllText($status) | ConvertFrom-Json)
  return $idle.listening -and !$idle.desktop -and !$idle.pid -and $idle.phase -eq 'sleep' -and
    !(Get-TestRelayProcess $watch) -and [IO.File]::ReadAllText($file).Contains($cfg.prefix) -and
    ([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $port)
}
function Assert-DirectWhileChecking([string]$Expected,[string]$Label) {
  $checks=[IO.File]::ReadAllText($log)
  [IO.File]::WriteAllText($file,$Expected)
  $duration=[Diagnostics.Stopwatch]::StartNew()
  do {
    # A short-lived TOML check can still be running. It must never publish
    # a gateway, change the file or invoke the login client.
    if((Test-Path -LiteralPath $status) -or [IO.File]::ReadAllText($file) -cne $Expected -or
       [IO.File]::ReadAllText($log) -cne $checks -or
       ([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $port)) {
      throw "Unexpected activation during $Label"
    }
    Start-Sleep -Milliseconds 90
  }while($duration.ElapsedMilliseconds -lt 1300)
  Wait-TestState {Test-Waiting $Expected} $Label
}
function Start-TestDesktop {
  Start-Process -FilePath $fixture -WorkingDirectory $base -WindowStyle Hidden -PassThru
}
function Invoke-TestRelay([string]$Argument,[int]$ExitCode=0) {
  $proc=Start-Process -FilePath $app -ArgumentList $Argument -WorkingDirectory $base -WindowStyle Hidden -PassThru
  if(!$proc.WaitForExit(18000) -or $proc.ExitCode -ne $ExitCode){throw "Failed $Argument"}
  $proc.Dispose()
}
function Test-OrderedLaunch([string]$Label) {
  $proof=Join-Path $base 'at-launch'
  [IO.File]::Delete($proof)
  $timer=[Diagnostics.Stopwatch]::StartNew()
  Invoke-TestRelay '--launch'
  Wait-TestState {Test-Path -LiteralPath $proof} $Label
  $record=[IO.File]::ReadAllText($proof)
  $atStart=$record.Substring($record.LastIndexOf([char]10)+1) | ConvertFrom-Json
  if(!$record.StartsWith("openai_base_url = ""http://127.0.0.1:$port$($cfg.prefix)""") -or
    !$atStart.ready -or !$atStart.listening -or $atStart.detached -or $atStart.unavailable -or
    $atStart.login -ne 'chatgpt' -or !$atStart.pid -or $atStart.mode -ne $cfg.mode) {
    throw "Desktop started before the gateway was ready ($Label)"
  }
  "OK  endpoint + worker verified at desktop entry ($($timer.ElapsedMilliseconds) ms including fixture launch)"
}
try {
  $desktop=Start-TestDesktop
  Invoke-TestRelay '--follow-next'
  Wait-TestState {Test-Waiting} 'explicit follow waits without opening a socket or taking over this desktop'
  Start-Sleep -Milliseconds 1300
  if(!(Test-Waiting)){throw 'Current desktop was reattached'}
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  Add-Type -AssemblyName System.Security
  $secret=[Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes('fixture-key'),$null,'CurrentUser')
  $cfg.providers=@(@{id='north';baseUrl='https://north.example.com/v1';secret=[Convert]::ToBase64String($secret)})
  [IO.File]::WriteAllText($settings,($cfg|ConvertTo-Json -Depth 4))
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
  [IO.File]::WriteAllText($file,$foreign)
  Start-Sleep -Milliseconds 550
  [IO.File]::WriteAllText($file,$original)
  Start-Sleep -Milliseconds 1400
  if(!(Test-Waiting)){throw 'Manual quit was undone by a provider change'}
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  Test-OrderedLaunch 'ordered restart after manual pause'
  $desktop=Get-TestRelayProcess $fixture
  Wait-TestState {Test-Connected} 'ordered restart preserves the saved route'
  $entryStamp=[IO.File]::GetLastWriteTimeUtc($file)
  $controller=Get-TestRelayProcess $app
  $worker=Get-Process -Id ([IO.File]::ReadAllText($status) | ConvertFrom-Json).pid
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  Wait-TestState {$worker.HasExited -and (Test-Standby)} 'desktop exit stops the worker with the same endpoint still ready'
  $controller.Refresh()
  $used=$controller.TotalProcessorTime
  Start-Sleep -Milliseconds 2400
  $controller.Refresh()
  "Idle controller: $([Math]::Round($controller.PrivateMemorySize64/1MB,1)) MiB private, $(($controller.TotalProcessorTime-$used).TotalMilliseconds) ms CPU over 2400 ms"
  if(!(Test-Standby)){throw 'Worker restarted while idle'}
  # No desktop process exists. Only accepting a socket can wake the worker.
  $timer=[Diagnostics.Stopwatch]::StartNew()
  $client=[Net.WebRequest]::Create("http://127.0.0.1:$port$($cfg.prefix)/responses")
  $client.Method='POST'
  $client.Timeout=6000
  $client.KeepAlive=$false
  try {
    $client.Proxy=$null
    $client.Headers['Authorization']='Bearer test-chat'
    $client.Headers['ChatGPT-Account-Id']='test-account'
    $client.Headers['Originator']='Codex Desktop'
    $body=[Text.Encoding]::ASCII.GetBytes('{"model":"gpt-6","input":"wake"}')
    $stream=$client.GetRequestStream()
    try {$stream.Write($body,0,$body.Length)} finally {$stream.Dispose()}
    $reader=[IO.StreamReader]::new($client.GetResponse().GetResponseStream())
    try {$reply=$reader.ReadToEnd()}finally{$reader.Dispose()}
    if($reply -ne '{"output":["north.example.com"]}'){throw 'First request bypassed the reserve'}
    "OK  first request after sleep honored the reserve ($($timer.ElapsedMilliseconds) ms)"
  } finally {$client.Abort()}
  Wait-TestState {Test-Standby} 'one request wakes the worker, then allows sleep again'
  Test-OrderedLaunch 'ordered launch from standby'
  if($controller.HasExited -or [IO.File]::GetLastWriteTimeUtc($file) -ne $entryStamp){throw 'Standby rewrote the endpoint'}
  $desktop=Get-TestRelayProcess $fixture
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  Wait-TestState {Test-Standby} 'ordered activation reuses the listener'
  Invoke-TestRelay '--detach'
  Wait-TestState {$controller.HasExited -and [IO.File]::ReadAllText($file) -ceq $original} 'detach also works while asleep'
  Invoke-TestRelay '--launch' 2
  if((Get-TestRelayProcess $fixture) -or (Test-Path -LiteralPath $marker)){throw 'Launcher overrode a permanent disconnect'}
  Invoke-TestRelay '--follow-next'
  Start-Sleep -Milliseconds 1400
  if(!(Test-Waiting)){throw 'Manual pause without a running desktop reconnected the controller'}
  $api=Join-Path $base 'api'
  [IO.File]::WriteAllText($api,'')
  Invoke-TestRelay '--launch' 2
  if((Get-TestRelayProcess $fixture) -or !(Test-Waiting)){throw 'Launcher ignored API-key sign-in'}
  [IO.File]::Delete($api)
  $blocked.Start()
  try {
    Invoke-TestRelay '--launch' 2
    if((Get-TestRelayProcess $fixture) -or [IO.File]::ReadAllText($file) -cne $original){throw 'Launcher mistook a busy port for readiness'}
  } finally {$blocked.Stop()}
  Invoke-TestRelay '--detach'
  Wait-TestState {!(Get-TestRelayProcess $watch)} 'failed launches keep Codex stopped and preserve direct access'
  [IO.File]::WriteAllText($marker,'0')
  Invoke-TestRelay '--startup'
  Wait-TestState {Test-Standby} 'Windows login arms the endpoint before any desktop exists'
  # A provider switch with no desktop must also release the listener.
  [IO.File]::WriteAllText($file,$foreign)
  Wait-TestState {Test-Waiting $foreign} 'native provider selected during standby'
  Invoke-TestRelay '--launch' 2
  if((Get-TestRelayProcess $fixture) -or [IO.File]::ReadAllText($file) -cne $foreign){throw 'Launcher overrode a native provider'}
  $before=[IO.File]::ReadAllText($log)
  $desktop=Start-TestDesktop
  Start-Sleep -Milliseconds 2300
  Wait-TestState {Test-Waiting $foreign} 'starting on a native provider keeps follow with no gateway'
  if([IO.File]::ReadAllText($file) -cne $foreign -or [IO.File]::ReadAllText($log) -cne $before){throw 'Native provider was touched'}
  $other="openai_base_url = 'https://another.example/v1'"+[Environment]::NewLine+$original
  Assert-DirectWhileChecking $other 'an unrelated custom gateway remains untouched'
  [IO.File]::WriteAllText($file,$original)
  Wait-TestState {Test-Connected} 'same desktop returns to OpenAI, attaches without a click'
  $previous=Get-TestRelayProcess $app
  $withProvider=[IO.File]::ReadAllText($file).Replace($original,$foreign)
  [IO.File]::WriteAllText($file,$withProvider)
  Wait-TestState {$previous.HasExited -and (Test-Waiting $foreign)} 'switching to a native provider releases the port and retains follow'
  Assert-DirectWhileChecking '[incomplete' 'invalid TOML cannot start a gateway'
  Assert-DirectWhileChecking '' 'a truncated file cannot start a gateway'
  $swap=Join-Path $base 'config.new'
  [IO.File]::WriteAllText($swap,$original)
  [IO.File]::Replace($swap,$file,(Join-Path $base 'config.bak'))
  Wait-TestState {Test-Connected} 'atomic replacement restores the entry after temporary config errors'
  [IO.File]::WriteAllText($file,$foreign)
  Wait-TestState {Test-Waiting $foreign} 'provider and URL replacement in one write preserves follow'
  [IO.File]::WriteAllText($api,'')
  [IO.File]::WriteAllText($file,$original)
  $before=[IO.File]::ReadAllText($log)
  Wait-TestState {[IO.File]::ReadAllText($log) -cne $before -and (Test-Waiting)} 'API login cannot activate Relay on the official provider'
  [IO.File]::Delete($api)
  Wait-TestState {Test-Connected} 'delayed ChatGPT login recovers without another config change'
  [IO.File]::WriteAllText($file,$original)
  Wait-TestState {!(Get-TestRelayProcess $app) -and !(Get-TestRelayProcess $watch) -and !(Test-Path -LiteralPath $marker)} 'removing just the URL is a deliberate disconnect'
  [IO.File]::WriteAllText($file,$foreign)
  & $exe 'panel-follow'
  if($LASTEXITCODE){throw 'Live follow panel failed'}
  Wait-TestState {Test-Waiting $foreign} 'closing the direct panel leaves just the wait helper'
  Invoke-TestRelay '--detach'
  Wait-TestState {!(Get-TestRelayProcess $watch)} 'disabling follow stops the helper'
  Invoke-TestRelay '--watch'
  Wait-TestState {Test-Waiting $foreign} 'explicit follow on a running third-party desktop'
  Invoke-TestRelay '--detach'
  Wait-TestState {!(Test-Path -LiteralPath $marker) -and !(Get-TestRelayProcess $watch)} 'permanent disconnect also stops waiting'
  [IO.File]::WriteAllText($file,$original)
  Start-Sleep -Milliseconds 1300
  if((Get-TestRelayProcess $app) -or (Test-Path -LiteralPath $marker)){throw 'Permanent disconnect was undone'}
  # A damaged installation must still restore the original endpoint.
  [IO.File]::Move($watch,$watch+'.missing')
  $controller=Start-Process -FilePath $app -ArgumentList '--connect' -WorkingDirectory $base -WindowStyle Hidden -PassThru
  Wait-TestState {Test-Connected} 'explicit connection works without a wait helper'
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  Wait-TestState {Test-Standby} 'standby does not depend on the optional wait helper'
  $event=[Threading.EventWaitHandle]::OpenExisting($scope+'.pause')
  try {[void]$event.Set()}finally{$event.Dispose()}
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
