Add-Type -AssemblyName System.Windows.Forms
. (Join-Path $PSScriptRoot 'Bridge.ps1')
$box=[System.Windows.Forms.MessageBox]
$title='卸载 Codex Relay'
$lock=$null
try {
  $scope='Local\CodexRelay.'+[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value+'.Setup'
  $created=$false
  $lock=[Threading.Mutex]::new($true,$scope,[ref]$created)
  if(!$created) { [void]$box::Show('安装或卸载正在进行，请稍后重试。',$title);return }
  $key='Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexRelay'
  $path=[Microsoft.Win32.Registry]::GetValue("HKEY_CURRENT_USER\$key",'InstallLocation','')
  if ($PSScriptRoot -ne $relayHome -or $path -ne $relayHome) {throw 'Wrong location'}
  if ($box::Show('将移除本机入口、快捷方式、应用和 Relay 保存的站点及密钥。Codex 的其他设置、账号、对话和 Windows 环境变量都会保留。要继续卸载吗？',
        $title,'YesNo','Question','Button2') -ne 'Yes') {return}
  $running=Get-Process -Name 'ChatGPT','Codex' -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -match '\\OpenAI\.Codex_[^\\]+\\app\\(ChatGPT|Codex)\.exe$'
  }
  $port=(Get-Content -Raw -LiteralPath $settingsPath -Encoding UTF8 | ConvertFrom-Json).port
  $connections=[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpConnections() |
    Where-Object { $_.LocalEndPoint.Port -eq $port -and $_.State -eq 'Established' }
  if ($running -or $connections) {
    [void]$box::Show('请先让当前任务结束，完全退出 Codex（包括托盘），再卸载。尚未更改配置。',$title)
    return
  }
  Restore-RelayEntry
  for ($i=0; $i -lt 60 -and (Get-RelayProcess); $i++) { Start-Sleep -Milliseconds 200 }
  if (Get-RelayProcess) { [void]$box::Show('已恢复直连。请关闭仍在编辑的窗口后重新卸载。',$title);return }
  Remove-RelayShortcuts $links $exe
  Remove-RelayFiles $relayHome
  [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKey($key,$false)
  [void]$box::Show('已卸载 Codex Relay。Codex 将使用原有的连接设置。',$title)
} catch {
  [void]$box::Show('卸载未完成。请检查文件权限，或重新运行安装程序，选择「移除本机入口」后重试。',$title)
  exit 1
} finally { if ($lock) { $lock.Dispose() } }
