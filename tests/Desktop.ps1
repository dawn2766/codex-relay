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
foreach($class in 'Host','Entry','Gateway','ShellIcons','Models','Ui','Reorder','Providers','Dashboard','Follow','Updates','UpdateDialog','SiteModels') {
  $arguments+=Join-Path $root "windows\$class.cs"
}
$exe=Join-Path $base 'TestHost.exe'
& $compiler /main:CodexRelay.DesktopTest "/out:$exe" @arguments (Join-Path $PSScriptRoot 'DesktopHost.cs') (Join-Path $PSScriptRoot 'ModeTest.cs') (Join-Path $PSScriptRoot 'UpdateTest.cs')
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
  const send=async req=>{
    const bytes=Buffer.isBuffer(req.body)?req.body:await readBody(req.body)
    if(req.url.endsWith('/models')){
      const data=req.url.includes('chatgpt.com')?{models:[{slug:'gpt-6',visibility:'list',priority:1}]}:
        req.headers.authorization==='Bearer picker-test'?{data:[{id:'org/new:free'}]}:{}
      return {status:200,headers:{},stream:Readable.from([Buffer.from(JSON.stringify(data))])}
    }
    if(bytes.includes('test-slow-response')){
      writeFileSync('in-flight','1')
      await new Promise(resolve=>setTimeout(resolve,450))
    }
    return {status:200,headers:{'content-type':'application/json'},
      stream:Readable.from([Buffer.from(JSON.stringify({output:[new URL(req.url).hostname]}))])}
  }
  send.close=()=>{}
  return send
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
# Status is replaced atomically, including immediately after a response.
# Let the publisher rename the open file and retry transient sharing failures.
function Read-TestStatus {
  for($attempt=0;;$attempt++){
    try {
      $stream=[IO.File]::Open($status,'Open','Read',([IO.FileShare]::Read -bor [IO.FileShare]::Delete))
      try {return ([IO.StreamReader]::new($stream)).ReadToEnd() | ConvertFrom-Json} finally {$stream.Dispose()}
    } catch [IO.IOException] {
      if($attempt -ge 10){throw}
      Start-Sleep -Milliseconds 20
    }
  }
}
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
  $resident=$cfg.Clone()
  $resident.alwaysOn=$true
  Test-StartupFailure 'busy gateway port' $resident $owned $original
  $broken=$resident.Clone()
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
      $state=Read-TestStatus
      if($state.ready -and $state.login -eq 'chatgpt'){$ready=$true;break}
    } catch [IO.IOException] { } # First publish or a transient sharing violation during replacement.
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
[IO.File]::WriteAllText($stub,'class Fixture { static void Main() { System.Threading.Thread.Sleep(120000); } }')
& $compiler /nologo /target:winexe "/out:$fixture" $stub
if($LASTEXITCODE){throw 'Fixture compilation failed'}
function Build-TestWatcher([switch]$Legacy) {
  $flags='WATCHER,RELAY_TEST'
  if($Legacy){$flags+=',LEGACY_WINDOWS'}
  & $compiler /nologo /platform:x64 /optimize+ /target:winexe "/define:$flags" "/r:$app" "/out:$watch" (Join-Path $root 'windows\Follow.cs')
  if($LASTEXITCODE){throw 'Watcher compilation failed'}
}
Build-TestWatcher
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
  $info=Read-TestStatus
  return $info.ready -and $info.login -eq 'chatgpt' -and !$info.detached -and
    [IO.File]::ReadAllText($file).StartsWith('openai_base_url') -and !(Get-TestRelayProcess $watch)
}
function Test-Waiting([string]$Expected=$original) {
  return (Test-Path -LiteralPath $marker) -and (Get-TestRelayProcess $watch) -and !(Get-TestRelayProcess $app) -and
    !(Test-Path -LiteralPath $status) -and [IO.File]::ReadAllText($file) -ceq $Expected -and
    !([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $port)
}
function Assert-TestRoute([string]$Expected,[string]$Model='gpt-6.3-astra',[string]$Origin='codex-im') {
  $request=[Net.WebRequest]::Create("http://127.0.0.1:$port$($cfg.prefix)/responses")
  $request.Proxy=$null
  $request.KeepAlive=$false
  $request.Method='POST'
  $request.ContentType='application/json'
  $request.Headers['Authorization']='Bearer test-chat'
  $request.Headers['ChatGPT-Account-Id']='test-account'
  $request.Headers['Originator']=$Origin
  $bytes=[Text.Encoding]::UTF8.GetBytes((@{model=$Model;input='local fixture'}|ConvertTo-Json))
  $stream=$request.GetRequestStream()
  try {$stream.Write($bytes,0,$bytes.Length)}finally{$stream.Dispose()}
  $reply=$request.GetResponse()
  try {
    $data=([IO.StreamReader]::new($reply.GetResponseStream())).ReadToEnd() | ConvertFrom-Json
    if($data.output[0] -cne $Expected){throw "Incorrect $Origin route, expected $Expected"}
  } finally {$reply.Dispose()}
}
function Test-ModelHelper([int]$ControllerId=0) {
  if(!(Test-Path -LiteralPath $status) -or (Get-TestRelayProcess $app) -or !(Get-TestRelayProcess $watch)){return $false}
  $info=Read-TestStatus
  return $info.modelsOnly -and $info.listening -and !$info.detached -and (!$ControllerId -or
    ($info.controller -eq $ControllerId -and $info.ready -and $info.mode -eq 'official' -and $info.last.site -eq 'official'))
}
function Assert-ModelRoutes {
  $client=New-Object Net.WebClient
  $client.Proxy=$null
  $client.Encoding=[Text.Encoding]::UTF8
  $client.Headers['Originator']='Codex Desktop'
  $client.Headers['ChatGPT-Account-Id']='test-account'
  $client.Headers['Authorization']='Bearer test-chat'
  try {
    $models=($client.DownloadString("http://127.0.0.1:$port$($cfg.prefix)/models") | ConvertFrom-Json).models
    if($models.Count -ne 3 -or $models[2].display_name -notlike 'north *'){throw 'Missing endpoint model after exit'}
    Assert-TestRoute 'chatgpt.com' $models[0].slug 'Codex Desktop'
    Assert-TestRoute 'north.example.com' $models[2].slug 'Codex Desktop'
    Assert-TestRoute 'chatgpt.com' $models[1].slug 'Codex Desktop'
    Assert-TestRoute 'chatgpt.com'
  } finally {$client.Dispose()}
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
  [IO.File]::WriteAllText($file,$foreign)
  Start-Sleep -Milliseconds 550
  [IO.File]::WriteAllText($file,$original)
  Start-Sleep -Milliseconds 1400
  if(!(Test-Waiting)){throw 'Manual quit was undone by a provider change'}
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  $desktop=Start-TestDesktop
  Wait-TestState {Test-Connected} 'restarting after manual quit reconnects automatically'
  $worker=Get-Process -Id (Read-TestStatus).pid
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  Wait-TestState {$worker.HasExited -and (Test-Waiting)} 'desktop exit closes gateway, worker and tray and restores config'
  $watcher=Get-TestRelayProcess $watch
  $watcher.Kill();[void]$watcher.WaitForExit(2500)
  $checks=[IO.File]::ReadAllText($log)
  Invoke-TestRelay '--startup'
  Wait-TestState {Test-Waiting} 'Windows login resumes an armed watcher without starting the gateway'
  Invoke-TestRelay '--startup'
  $watcher=Get-TestRelayProcess $watch
  $cpu=$watcher.TotalProcessorTime
  Start-Sleep -Milliseconds 3200
  $watcher.Refresh()
  if(@(Get-TestRelayProcess $watch).Count -ne 1 -or $watcher.HasExited -or !(Test-Waiting) -or [IO.File]::ReadAllText($log) -cne $checks) {
    throw 'Duplicate startup launched a controller, checked credentials or lost the watcher'
  }
  "OK  only one helper at login, no credentials or port. Private memory $([Math]::Round($watcher.PrivateMemorySize64/1MB,1)) MiB and CPU $(($watcher.TotalProcessorTime-$cpu).TotalMilliseconds) ms over 3200 ms"
  Invoke-TestRelay '--detach'
  Wait-TestState {!(Get-TestRelayProcess $watch)} 'cancel at login leaves no helper'
  [IO.File]::WriteAllText($file,$owned)
  Invoke-TestRelay '--startup'
  Wait-TestState {Test-Waiting} 'stale owned entry from an interrupted shutdown is removed before waiting'
  [IO.File]::WriteAllText($file,$foreign)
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
  $api=Join-Path $base 'api'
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
  # Exercise the older Windows fallback with the same entry point, both
  # when the desktop exists already and when it starts after the helper.
  Build-TestWatcher -Legacy
  # An untouched default installation can have no config at all. Removing
  # the last owned URL then leaves an empty file on the next desktop start.
  [IO.File]::Delete($file)
  Invoke-TestRelay '--watch'
  Wait-TestState {Test-Connected} 'legacy fallback attaches to a running desktop without pre-existing config'
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  Wait-TestState {Test-Waiting ''} 'default config restored after desktop exit'
  $otherDir=[IO.Directory]::CreateDirectory((Join-Path $base 'other')).FullName
  $decoy=Join-Path $otherDir 'RelayFixture.exe'
  Copy-Item -LiteralPath $fixture -Destination $decoy
  $unrelated=Start-Process -FilePath $decoy -WorkingDirectory $otherDir -WindowStyle Hidden -PassThru
  try {
    Start-Sleep -Milliseconds 1200
    if(!(Test-Waiting '')){throw 'A same-name process outside the desktop directory activated Relay'}
    $desktop=Start-TestDesktop
    Wait-TestState {Test-Connected} 'legacy fallback ignores a namesake and reconnects with unchanged empty config'
  } finally {
    if(!$unrelated.HasExited){$unrelated.Kill();[void]$unrelated.WaitForExit(2500)}
    $unrelated.Dispose()
  }
  Invoke-TestRelay '--detach'
  Wait-TestState {!(Get-TestRelayProcess $app) -and !(Test-Path -LiteralPath $marker)} 'disconnect after default config follow'
  [IO.File]::WriteAllText($file,$original)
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
  $cfg.providers=@(@{id='north';baseUrl='https://north.example.com/v1';inline=$true;imported=$true;envKey=''})
  $original+="[model_providers.north]`nname='North'`nbase_url='https://north.example.com/v1'`nexperimental_bearer_token='test-only'`n"
  [IO.File]::WriteAllText($file,$original)
  [IO.File]::WriteAllText($settings,($cfg|ConvertTo-Json -Depth 4))
  [IO.File]::WriteAllText($marker,'-1')
  $controller=Start-Process -FilePath $app -ArgumentList '--startup' -WorkingDirectory $base -WindowStyle Hidden -PassThru
  Wait-TestState {(Test-Connected) -and !(Test-Path -LiteralPath $marker)} 'Windows login resumes resident gateway with no desktop open'
  $revision=(Read-TestStatus).revision
  Assert-TestRoute 'chatgpt.com'
  $cfg.codexIm=$true
  [IO.File]::WriteAllText($settings,($cfg|ConvertTo-Json -Depth 4))
  Invoke-TestRelay '--refresh'
  Wait-TestState {(Read-TestStatus).revision -gt $revision} 'resident gateway reloads IM opt-in'
  Assert-TestRoute 'north.example.com'
  $desktop=Start-TestDesktop
  Wait-TestState {(Read-TestStatus).desktop} 'desktop detected during resident IM routing'
  Assert-TestRoute 'north.example.com'
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  Wait-TestState {!(Read-TestStatus).desktop} 'desktop exit detected'
  Start-Sleep -Milliseconds 2500
  Assert-TestRoute 'north.example.com'
  Wait-TestState {!$controller.HasExited -and (Test-Connected)} 'Codex IM stays on automatic fallback before, during and after desktop use'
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

  # Keep the model picker, but close the panel, tray and automatic routing.
  [IO.File]::Move($watch+'.missing',$watch)
  $cfg.alwaysOn=$false
  $cfg.mode='north'
  $cfg.providers[0].models=@('gpt-6')
  $cfg.officialModels=@('gpt-6')
  [IO.File]::WriteAllText($settings,($cfg|ConvertTo-Json -Depth 5))
  [IO.File]::WriteAllText($file,$original)
  $desktop=Start-TestDesktop
  $controller=Start-Process -FilePath $app -ArgumentList '--connect' -WorkingDirectory $base -WindowStyle Hidden -PassThru
  Wait-TestState {Test-Connected} 'starting with pinned site and model aliases'
  $event=[Threading.EventWaitHandle]::OpenExisting($scope+'.pause')
  try {[void]$event.Set()}finally{$event.Dispose()}
  Wait-TestState {$controller.HasExited -and (Test-ModelHelper)} 'exit transfers to the model listener without the tray'
  if((Read-TestStatus).pid){throw 'Model helper started a worker before a request'}
  Assert-ModelRoutes
  $desktop.Kill();[void]$desktop.WaitForExit(2500)
  $worker=Get-Process -Id (Read-TestStatus).pid
  # An open client and then a burst shorter than one controller tick must
  # both defer retirement. The last disconnect starts the five-second grace.
  $client=[Net.Sockets.TcpClient]::new('127.0.0.1',$port)
  try {
    if($worker.WaitForExit(5500)){throw 'Worker stopped while a client was connected'}
  } finally {$client.Dispose()}
  Start-Sleep -Milliseconds 1800
  Assert-TestRoute 'chatgpt.com'
  $grace=[Diagnostics.Stopwatch]::StartNew()
  if(!$worker.WaitForExit(8500) -or $grace.ElapsedMilliseconds -lt 4500){throw 'Unexpected worker idle timeout'}
  Wait-TestState {(Read-TestStatus).phase -eq 'idle'} "idle listener released worker after $($grace.ElapsedMilliseconds) ms"
  $helper=Get-TestRelayProcess $watch
  $cpu=$helper.TotalProcessorTime
  Start-Sleep -Milliseconds 2500
  $helper.Refresh()
  "OK  idle model helper private memory $([Math]::Round($helper.PrivateMemorySize64/1MB,1)) MiB and CPU $(($helper.TotalProcessorTime-$cpu).TotalMilliseconds) ms over 2500 ms"
  $desktop=Start-TestDesktop
  Assert-ModelRoutes
  Wait-TestState {Test-ModelHelper $helper.Id} 'same listener serves explicit models and only sends ordinary requests to the subscription after restart'
  if(([IO.File]::ReadAllText($settings)|ConvertFrom-Json).mode -ne 'north'){throw 'Lost the original pinned preference'}
  $event=[Threading.EventWaitHandle]::OpenExisting($scope+'.stop')
  try {[void]$event.Set()}finally{$event.Dispose()}
  Wait-TestState {!(Get-TestRelayProcess $watch)} 'model helper stops for an update'
  [IO.File]::WriteAllText($file,$original)
  [IO.File]::WriteAllText($marker,'-1')
  Invoke-TestRelay '--startup'
  Wait-TestState {Test-ModelHelper} 'Windows login restores model listener only'
  Assert-ModelRoutes
  Invoke-TestRelay '--detach'
  Wait-TestState {!(Get-TestRelayProcess $watch) -and !(Test-Path -LiteralPath (Join-Path $base 'models-only')) -and
    [IO.File]::ReadAllText($file) -ceq $original} 'full disconnect clears model listener and restores the user config'
}finally{
  foreach($path in @($fixture,$watch,$app)){
    foreach($process in (Get-TestRelayProcess $path)) {
      if(!$process.HasExited){$process.Kill();[void]$process.WaitForExit(2500)}
    }
  }
}
