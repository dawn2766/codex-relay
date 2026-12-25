# Inspect the actual single-file installer without touching the user's Codex configuration.
param([Parameter(Mandatory=$true)][string]$TestDirectory)
$ErrorActionPreference='Stop'
$project=Split-Path -Parent $PSScriptRoot
$base=(Resolve-Path -LiteralPath $TestDirectory).Path
if (Get-ChildItem -LiteralPath $base -Force) {throw 'Test folder must be empty'}
$assembly=[Reflection.Assembly]::LoadFrom((Join-Path $project 'dist\CodexRelay-Setup-x64.exe'))
$files=$assembly.GetType('CodexRelay.TransferFiles')
$local=$assembly.GetType('CodexRelay.Local')
$bundle=$assembly.CreateInstance('CodexRelay.Payload')
if(!$bundle){throw 'Cannot validate payload'}
try {
  $trial=$bundle.Folder
  $cfg=$files::NewSettings($trial,(Join-Path $base 'mock-codex.exe'))
  if($cfg.providers.Count){throw 'Found a preconfigured site'}
  $env:CODEX_HOME=$base
  $fixture=Join-Path $base 'config.toml'
  $original="model_provider = 'openai'"+[Environment]::NewLine+"[model_providers.north]"+[Environment]::NewLine+"base_url = 'https://north.example.com/v1'"+[Environment]::NewLine+"env_key = 'NORTH_API_KEY'"+[Environment]::NewLine
  [IO.File]::WriteAllText($fixture,$original)
  $catalog=$local::Scan($cfg.node,$trial)
  if(!$catalog.official -or $catalog.sites.Count -ne 1 -or $catalog.sites[0].envKey -ne 'NORTH_API_KEY'){throw 'Unexpected discovery'}
  $next=$files::SetRoute($original,$cfg,$false)
  if(!$next.EndsWith($original)) {throw 'Fixture modified'}
  $files::Commit($fixture,$original,$next)
  if(!$files::Read($fixture).StartsWith('openai_base_url')){throw 'Could not set entry'}
  $managed=$local::Scan($cfg.node,$trial)
  if($managed.Warning($cfg,$next) -or !$managed.Warning($cfg,$next.Replace('127.0.0.1','other.example'))) {throw 'Endpoint warning failed'}
  $direct=$next.Replace("'openai'","'north'")
  $files::Commit($fixture,$next,$direct)
  $bypass=$local::Scan($cfg.node,$trial)
  if ($bypass.official -or !$bypass.Warning($cfg,$direct)) {throw 'Direct provider not detected'}
  $files::Commit($fixture,$direct,$next)
  if($files::SetRoute($next,$cfg,$false) -cne $next){throw 'Config not idempotent'}
  $blocked=$false
  try {$null=$files::SetRoute($next.Replace('127.0.0.1','other.example'),$cfg,$false)}catch{$blocked=$true}
  if(!$blocked){throw 'Other route overwritten'}
  $files::Commit($fixture,$next,$files::SetRoute($next,$cfg,$true))
  if($files::Read($fixture) -cne $original){throw 'Restore mismatch'}
  $dummy=Join-Path $base 'new-config.toml'
  $files::Commit($dummy,'',$files::SetRoute('',$cfg,$false))
  if(!$files::Read($dummy).StartsWith('openai_base_url')){throw 'Creation failed'}
  $entry=$assembly.GetType('CodexRelay.Entry')
  $bom=[string][char]0xFEFF + $original
  if($entry::SetRoute($entry::SetRoute($bom,$cfg,$false),$cfg,$true) -cne $bom){throw 'BOM lost'}
  $foreign=$next.Replace('127.0.0.1','other.example')
  if($entry::SetRoute($foreign,$cfg,$true) -cne $foreign){throw 'Foreign setting lost'}
  $cfg.configPath=$fixture
  $later=$next+"# later edit"+[Environment]::NewLine
  $files::Commit($fixture,$original,$later)
  $env:CODEX_HOME=$trial
  if(!$entry::Detach($cfg,$base,$false) -or $files::Read($fixture) -cne $later.Substring($next.Length-$original.Length)) {throw 'Removal lost edits after a home directory change'}
  $env:CODEX_HOME=$base
  $link=Join-Path $base 'test.lnk'
  $files::Shortcut($link,$trial,$true,$false)
  if ((New-Object -ComObject WScript.Shell).CreateShortcut($link).Arguments -ne '--startup') {throw 'Link failed'}
  $shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut($link)
  if ($shortcut.IconLocation -notmatch 'Relay\.2\.ico,\s*0$' -or !(Test-Path -LiteralPath (Join-Path $trial 'Relay.2.ico'))) {throw 'Shortcut icon missing'}
  $app=(New-Object -ComObject Shell.Application).NameSpace($base).ParseName('test.lnk').ExtendedProperty('System.AppUserModel.ID')
  if ($app -ne 'Dawn.CodexRelay.Desktop'){throw 'App identity mismatch'}
  $files::Shortcut($link,$trial,$true,$true)
  if(Test-Path -LiteralPath $link){throw 'Failed to remove test link'}
  'Verified payload, provider detection, conflict handling, config restore, shortcut creation and removal'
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
  . (Join-Path $trial 'Bridge.ps1')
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
  Remove-RelayFiles $isolated
  if ((Get-ChildItem -LiteralPath $isolated -Force | Measure-Object).Count -ne 1 -or !(Test-Path -LiteralPath $mine)){throw 'Unsafe uninstall'}
  'Verified uninstall scope, foreign settings, post-install edits, BOM, shortcut icon and AppUserModelID'
} finally { $bundle.Dispose() }
if(Test-Path -LiteralPath $trial){throw 'Unexpected staging residue'}
'Verified automatic cleanup'
