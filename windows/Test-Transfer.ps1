# Inspect the actual single-file installer without touching the user's Codex configuration.
param([Parameter(Mandatory=$true)][string]$TestDirectory)
$ErrorActionPreference='Stop'
$project=Split-Path -Parent $PSScriptRoot
$base=(Resolve-Path -LiteralPath $TestDirectory).Path
if (Get-ChildItem -LiteralPath $base -Force) {throw 'Test folder must be empty'}
$assembly=[Reflection.Assembly]::LoadFrom((Join-Path $project 'dist\CodexRelay-Setup-x64.exe'))
$files=$assembly.GetType('CodexRelay.TransferFiles')
$entry=$assembly.GetType('CodexRelay.Entry')
$local=$assembly.GetType('CodexRelay.Local')
function Assert-SetupAction($Button,[string]$Expected) {
  $label=$Button.Content.Children[0].Text
  $name=[Windows.Automation.AutomationProperties]::GetName($Button)
  if($label -ne $Expected -or $name -ne $Expected){throw "Expected '$Expected', got '$label' (accessible name '$name')"}
}
$bundle=$assembly.CreateInstance('CodexRelay.Payload')
if(!$bundle){throw 'Cannot validate payload'}
try {
  $trial=$bundle.Folder
  & (Join-Path $trial 'bin\node.exe') -e "const ws=require(process.argv[1]);if(!ws.WebSocketServer||!ws.WebSocket)process.exit(1)" (Join-Path $trial 'src\ws\index.js')
  if($LASTEXITCODE){throw 'Missing WebSocket module in installed payload'}
  'Verified bundled WebSocket implementation'
  $cfg=$files::NewSettings($trial,(Join-Path $base 'mock-codex.exe'))
  if($cfg.providers.Count){throw 'Found a preconfigured site'}
  $env:CODEX_HOME=$base
  $fixture=Join-Path $base 'config.toml'
  $original="model_provider = 'openai'"+[Environment]::NewLine+"[model_providers.north]"+[Environment]::NewLine+"base_url = 'https://north.example.com/v1'"+[Environment]::NewLine+"env_key = 'NORTH_API_KEY'"+[Environment]::NewLine
  [IO.File]::WriteAllText($fixture,$original)
  $catalog=$local::Scan($cfg.node,$trial)
  if(!$catalog.official -or $catalog.sites.Count -ne 1 -or $catalog.sites[0].envKey -ne 'NORTH_API_KEY'){throw 'Unexpected discovery'}
  $next=$entry::SetRoute($original,$cfg,$false)
  if(!$next.EndsWith($original)) {throw 'Fixture modified'}
  $entry::Commit($fixture,$original,$next)
  if(!$entry::Read($fixture).StartsWith('openai_base_url')){throw 'Could not set entry'}
  $managed=$local::Scan($cfg.node,$trial)
  if(!$managed.custom -or !$managed.official){throw 'Installed route not detected'}
  $direct=$next.Replace("'openai'","'north'")
  $entry::Commit($fixture,$next,$direct)
  $bypass=$local::Scan($cfg.node,$trial)
  if ($bypass.official -or $bypass.provider -ne 'north') {throw 'Direct provider not detected'}
  $setup=$assembly.GetType('CodexRelay.TransferSetup')
  foreach($data in $bypass,$catalog) {
    $second=$assembly.CreateInstance('CodexRelay.Site')
    $second.id='south';$second.baseUrl='https://south.example.com/v1';$second.inline=$true
    $data.sites.Add($second)
    $dialog=[Activator]::CreateInstance($setup,@($data))
    try {
      $button=$setup.GetField('action','Instance,NonPublic').GetValue($dialog)
      $choices=$setup.GetField('choices','Instance,NonPublic').GetValue($dialog)
      $none=if($data.official){'安装并接入'}else{'仅安装'}
      $one=if($data.official){'安装并接入（导入 1 个站点）'}else{'安装并导入 1 个站点'}
      $two=if($data.official){'安装并接入（导入 2 个站点）'}else{'安装并导入 2 个站点'}
      Assert-SetupAction $button $none
      $manual=$choices[0].Item2.Parent.Parent.Children | Where-Object {$_ -is [Windows.Controls.CheckBox]}
      if(!$manual -or $manual.IsEnabled -or $manual.IsChecked){throw 'Unexpected manual-only default'}
      $choices[0].Item2.IsChecked=$true
      if(!$manual.IsEnabled){throw 'Missing manual-only choice during setup'}
      $manual.IsChecked=$true
      if(!$choices[0].Item1.excludeFromAuto -or $choices[1].Item1.excludeFromAuto){throw 'Manual-only selection is not scoped to one site'}
      Assert-SetupAction $button $one
      $choices[1].Item2.IsChecked=$true
      Assert-SetupAction $button $two
      $choices[0].Item2.IsChecked=$false
      if($manual.IsEnabled){throw 'Manual-only choice should follow the import checkbox'}
      Assert-SetupAction $button $one
      $choices[1].Item2.IsChecked=$false
      Assert-SetupAction $button $none
    } finally {$dialog.Close()}
  }
  'Verified setup import counts and accessible names for direct and gateway installs'
  $entry::Commit($fixture,$direct,$next)
  if($entry::SetRoute($next,$cfg,$false) -cne $next){throw 'Config not idempotent'}
  $owned=$entry::SetRoute('',$cfg,$false)
  $multiline='developer_instructions = """'+[Environment]::NewLine+'[notes]'+[Environment]::NewLine+'"""'
  foreach ($prelude in @('# example """',$multiline,"developer_instructions = '''sample'''")) {
    $before=$prelude+[Environment]::NewLine
    $edited=$before+$owned+$original
    if($entry::SetRoute($edited,$cfg,$true) -cne ($before+$original)){throw 'Could not restore after multiline TOML'}
  }
  foreach ($prelude in @('[profiles.dev]','developer_instructions = """')) {
    $nested=$prelude+[Environment]::NewLine+$owned
    $blocked=$false
    try {$blocked=$entry::SetRoute($nested,$cfg,$true) -ceq $nested} catch {$blocked=$true}
    if(!$blocked){throw 'Removed a nested TOML example'}
  }
  $blocked=$false
  try {$null=$entry::SetRoute($next.Replace('127.0.0.1','other.example'),$cfg,$false)}catch{$blocked=$true}
  if(!$blocked){throw 'Other route overwritten'}
  $entry::Commit($fixture,$next,$entry::SetRoute($next,$cfg,$true))
  if($entry::Read($fixture) -cne $original){throw 'Restore mismatch'}
  $dummy=Join-Path $base 'new-config.toml'
  $entry::Commit($dummy,'',$entry::SetRoute('',$cfg,$false))
  if(!$entry::Read($dummy).StartsWith('openai_base_url')){throw 'Creation failed'}
  $bom=[string][char]0xFEFF + $original
  if($entry::SetRoute($entry::SetRoute($bom,$cfg,$false),$cfg,$true) -cne $bom){throw 'BOM lost'}
  $foreign=$next.Replace('127.0.0.1','other.example')
  if($entry::SetRoute($foreign,$cfg,$true) -cne $foreign){throw 'Foreign setting lost'}
  $cfg.configPath=$fixture
  $later=$next+"# later edit"+[Environment]::NewLine
  $entry::Commit($fixture,$original,$later)
  $env:CODEX_HOME=$trial
  if(!$entry::Detach($cfg) -or $entry::Read($fixture) -cne $later.Substring($next.Length-$original.Length)) {throw 'Removal lost edits after a home directory change'}
  if($entry::Owned($cfg)){throw 'Detached relay would open the local port on startup'}
  $entry::Commit($fixture,$entry::Read($fixture),$next)
  if(!$entry::Owned($cfg)){throw 'Attached installation would skip startup'}
  if(!$entry::Detach($cfg) -or $entry::Owned($cfg)){throw 'Manual exit would unexpectedly reattach'}
  $entry::Commit($fixture,$entry::Read($fixture),$next)
  $bad=[Activator]::CreateInstance($assembly.GetType('CodexRelay.Settings'))
  $bad.configPath=$fixture
  $bad.port=$cfg.port
  $bad.weekReserve=200
  $bad.providers=$null
  $bad.prefix='/unknown'
  $blocked=$false
  try {$null=$entry::Detach($bad)} catch {$blocked=$true}
  if(!$blocked -or $entry::Read($fixture) -cne $next){throw 'Unverified endpoint was accepted for recovery'}
  $bad.prefix=$cfg.prefix
  if(!$entry::Detach($bad) -or $entry::Read($fixture) -cne $original){throw 'Broken sites prevented endpoint recovery'}
  'Verified recovery without valid provider or quota settings'
  $picker=Join-Path $base 'models_cache.json'
  $slug='relay-0123456789abcdef01234567'
  $modelData=@{etag='"'+$slug+'"';client_version='fixture';models=@(@{slug='gpt-6';priority=4},@{slug=$slug})}
  $relayCache=$modelData | ConvertTo-Json -Depth 5
  [IO.File]::WriteAllText($picker,$relayCache)
  # Older versions could exit completely and leave a tagged picker behind.
  if($entry::Owned($cfg) -or (Test-Path -LiteralPath (Join-Path $base 'models-only'))){throw 'Expected direct installation'}
  $entry::ClearAliases($fixture)
  if($entry::Read($fixture) -cne $original){throw 'Offline picker cleanup changed the native configuration'}
  $clean=[IO.File]::ReadAllText($picker) | ConvertFrom-Json
  if($clean.etag -or $clean.client_version -ne 'fixture' -or $clean.models.Count -ne 1 -or
    $clean.models[0].slug -ne 'gpt-6' -or $clean.models[0].priority -ne 4){throw 'Corrupt picker after restoring direct access'}
  foreach($sample in $relayCache.Replace($slug,'relay-short'),$relayCache.Replace('etag','other'),'{invalid') {
    [IO.File]::WriteAllText($picker,$sample)
    $entry::ClearAliases($fixture)
    if([IO.File]::ReadAllText($picker) -cne $sample){throw 'Foreign or damaged cache was changed'}
  }
  [IO.File]::WriteAllText($picker,$relayCache)
  $lock=[IO.File]::Open($picker,'Open','Read','None')
  try {
    $entry::Commit($fixture,$original,$next)
    if(!$entry::Detach($cfg) -or $entry::Read($fixture) -cne $original){throw 'A locked cache blocked restoration'}
  } finally {$lock.Dispose()}
  'Verified selective model cache cleanup and direct access despite a locked cache'
  $env:CODEX_HOME=$base
  $link=Join-Path $base 'test.lnk'
  $files::Shortcut($link,$trial,$true)
  if ((New-Object -ComObject WScript.Shell).CreateShortcut($link).Arguments -ne '--startup') {throw 'Link failed'}
  $shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut($link)
  if ($shortcut.IconLocation -notmatch 'Relay\.2\.ico,\s*0$' -or !(Test-Path -LiteralPath (Join-Path $trial 'Relay.2.ico'))) {throw 'Shortcut icon missing'}
  $app=(New-Object -ComObject Shell.Application).NameSpace($base).ParseName('test.lnk').ExtendedProperty('System.AppUserModel.ID')
  if ($app -ne 'Dawn.CodexRelay.Desktop'){throw 'App identity mismatch'}
  $legacy=Join-Path $base 'Codex + Relay.lnk'
  $linkWriter=(New-Object -ComObject WScript.Shell).CreateShortcut($legacy)
  $linkWriter.TargetPath=Join-Path $trial 'CodexRelay.exe'
  $linkWriter.Description='确认 Relay 就绪后启动 Codex'
  $linkWriter.Arguments='--panel'
  $linkWriter.Save()
  $files::RemoveLegacyLauncher($base,$trial)
  if(!(Test-Path -LiteralPath $legacy)){throw 'Modified link was deleted'}
  $linkWriter.Arguments='--launch'
  $linkWriter.Save()
  $files::RemoveLegacyLauncher($base,$base)
  if(!(Test-Path -LiteralPath $legacy)){throw 'Unrelated link was deleted'}
  $files::RemoveLegacyLauncher($base,$trial)
  if(Test-Path -LiteralPath $legacy){throw 'Obsolete launcher retained'}
  'Verified old launcher cleanup and preservation of unrelated links'
  . (Join-Path $trial 'Bridge.ps1')
  Remove-RelayShortcuts @($link) (Join-Path $base 'other.exe')
  if(!(Test-Path -LiteralPath $link)){throw 'Removed unrelated link'}
  Remove-RelayShortcuts @($link) (Join-Path $trial 'CodexRelay.exe')
  if(Test-Path -LiteralPath $link){throw 'Failed to remove test link'}
  'Verified payload, provider detection, conflict handling, config restore, shortcut creation and removal'
  $entry::Commit($fixture,$entry::Read($fixture),$next)
  $psi=New-Object Diagnostics.ProcessStartInfo -ArgumentList $cfg.node,'--use-system-ca "src\worker.mjs"'
  $psi.WorkingDirectory=$trial
  $psi.UseShellExecute=$false
  $psi.CreateNoWindow=$true
  $psi.RedirectStandardInput=$true
  $psi.RedirectStandardOutput=$true
  $psi.RedirectStandardError=$true
  $worker=[Diagnostics.Process]::Start($psi)
  try {
    $params=@{command='configure';mode='auto';port=$cfg.port;prefix=$cfg.prefix;executable=$cfg.executable;
      providers=@(@{id='north';baseUrl='https://north.example.com/v1';envKey='NORTH_API_KEY';key='fake-key';imported=$true})}
    $worker.StandardInput.WriteLine(($params | ConvertTo-Json -Depth 8 -Compress))
    $reply=$worker.StandardOutput.ReadLineAsync()
    if (!$reply.Wait(6500) -or !$reply.Result) {throw 'Worker startup failed'}
    if (($reply.Result | ConvertFrom-Json).usable[0] -ne 'north') {throw 'Key binding failed'}
    $client=[Net.Sockets.TcpClient]::new('127.0.0.1',$cfg.port);$client.Dispose()
    'Verified embedded worker and approved site binding'
  } finally {
    $worker.StandardInput.Close()
    if(!$worker.WaitForExit(2500)){$worker.Kill()}
    $worker.Dispose()
  }
  $tokens=$null;$errors=$null
  [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $trial 'Uninstall.ps1'),[ref]$tokens,[ref]$errors)
  if ($errors.Count) {throw 'Invalid uninstall script'}
  $isolated=Join-Path $base 'CodexRelay'
  [void][IO.Directory]::CreateDirectory($isolated)
  $package=$assembly.GetType('CodexRelay.Package')
  foreach ($rel in $package::Files.Keys) {
    $target=Join-Path $isolated $rel
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
    [IO.File]::WriteAllText($target,'fixture')
  }
  $mine=Join-Path $isolated 'personal.txt'
  [IO.File]::WriteAllText($mine,'keep')
  $other=Join-Path $isolated 'update-keep.exe'
  [IO.File]::WriteAllText($other,'keep')
  [IO.File]::WriteAllText((Join-Path $isolated 'update.json'),'fixture')
  [IO.File]::WriteAllText((Join-Path $isolated 'models-only'),'1')
  [IO.File]::WriteAllText((Join-Path $isolated 'update-0123456789abcdef0123456789abcdef.exe'),'fixture')
  Remove-RelayFiles $isolated
  if ((Get-ChildItem -LiteralPath $isolated -Force | Measure-Object).Count -ne 2 -or
      !(Test-Path -LiteralPath $mine) -or !(Test-Path -LiteralPath $other)){throw 'Unsafe uninstall'}
  'Verified uninstall scope, foreign settings, post-install edits, BOM, shortcut icon and AppUserModelID'
} finally { $bundle.Dispose() }
if(Test-Path -LiteralPath $trial){throw 'Unexpected staging residue'}
'Verified automatic cleanup'
