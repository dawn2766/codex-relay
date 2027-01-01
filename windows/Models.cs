using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyFileVersion(CodexRelay.Local.Version)]
[assembly: System.Reflection.AssemblyInformationalVersion(CodexRelay.Local.Version)]

namespace CodexRelay {
  public class Site {
    public string id,baseUrl,envKey,secret,compactTarget;
    public bool inline,imported,disabled,excludeFromAuto,webSocket,compactEndpoint;
    public string[] models=new string[0];
    public static bool ValidModel(string model) {
      return Regex.IsMatch(model??"", @"^(?!relay-[a-f0-9]{24}\z)[\p{L}\p{N}_~\[][\p{L}\p{N}._:/@+~\[\]-]{0,159}\z");
    }
    public object Worker(bool waiting=false) {
      return new {id,baseUrl,envKey,imported,inline,disabled,excludeFromAuto,models,webSocket,compactEndpoint,
        compactTarget=compactEndpoint?null:compactTarget,key=waiting?"":ReadKey()};
    }
    public void CopyEndpointSettings(Site source) {
      models=source.models;
      webSocket=source.webSocket;
      compactEndpoint=source.compactEndpoint;
      compactTarget=source.compactTarget;
    }
    public static bool AllowedVariable(string name) {
      return Regex.IsMatch(name??"",@"^[A-Za-z_][A-Za-z0-9_]{0,100}(?:KEY|TOKEN)\z",RegexOptions.IgnoreCase) &&
        !Regex.IsMatch(name,@"^(OPENAI|CHATGPT|CODEX|AWS|GITHUB|AZURE)_",RegexOptions.IgnoreCase);
    }
    public static bool ValidKey(string key) {
      return !String.IsNullOrEmpty(key) && key.Length<=4096 && key.All(c=>c>=33 && c<=126);
    }
    public string ReadKey() {
      if(disabled || inline) return "";
      try {
        string value;
        if(!String.IsNullOrEmpty(secret) && !imported)
          value=Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(secret),null,DataProtectionScope.CurrentUser));
        else if(AllowedVariable(envKey)) {
          value=(Environment.GetEnvironmentVariable(envKey,EnvironmentVariableTarget.User)
            ?? Environment.GetEnvironmentVariable(envKey,EnvironmentVariableTarget.Machine) ?? "").Trim();
        } else return "";
        return ValidKey(value)?value:"";
      }catch{}
      return "";
    }
    public void Protect(string value) {
      secret=String.IsNullOrEmpty(value)?"":Convert.ToBase64String(ProtectedData.Protect(
        Encoding.UTF8.GetBytes(value),null,DataProtectionScope.CurrentUser));
    }
    public bool Matches(Site s) {
      return s!=null && id==s.id && baseUrl==s.baseUrl && envKey==s.envKey && inline==s.inline;
    }
    public static bool ValidId(string id) {
      return Regex.IsMatch(id??"", @"^[a-zA-Z0-9_-]{1,32}\z") &&
        !new[]{"auto","official","local","openai","chatgpt"}.Contains(id.ToLowerInvariant());
    }
    public static bool ValidEndpoint(string url) {
      Uri uri;
      return Uri.TryCreate(url,UriKind.Absolute,out uri) &&
        Regex.IsMatch(url,@"^https://[a-z0-9.-]+\.[a-z]{2,}(:[0-9]+)?(/[a-z0-9/_.~-]*)?\z",RegexOptions.IgnoreCase)
        && !url.TrimEnd('/').EndsWith("/responses",StringComparison.OrdinalIgnoreCase) && !url.Contains("..");
    }
    public string Source(bool? available=null) {
      if(disabled)return "已停用";
      if(inline)return available==false?"检查配置":"配置文件";
      if(!(available??(ReadKey()!="")))return "缺少密钥";
      return !String.IsNullOrEmpty(secret)?"本机加密":"环境变量";
    }
  }
  public class Settings {
    public string node,executable,prefix,mode,configPath;
    public int port;
    public bool alwaysOn,strictReserve,codexIm,officialWebSocket;
    public bool quotaAlerts=true,checkUpdates=true;
    public const int DefaultFiveHour=5,DefaultWeek=2;
    public int fiveHourReserve=DefaultFiveHour,weekReserve=DefaultWeek;
    public List<Site> providers;
    public string[] officialModels=new string[0];
    public string CodexPath() {return File.Exists(executable)?executable:Local.FindCodex();}
    public bool HasSiteModels() {return providers!=null && providers.Any(p=>!p.disabled && p.models.Length>0);}
    public bool HasModels() {return officialModels.Length>0 || HasSiteModels();}
    public void ValidateEntry() {
      if(!String.IsNullOrEmpty(configPath) && (!Path.IsPathRooted(configPath) ||
        !String.Equals(Path.GetFileName(configPath),"config.toml",StringComparison.OrdinalIgnoreCase)))
        throw new InvalidDataException("配置文件路径无效。");
      if(port<1024 || port>65535 || !Regex.IsMatch(prefix??"", @"^/[0-9a-f]{32,64}/codex\z"))
        throw new InvalidDataException("本机入口配置无效。");
    }
    public void Validate() {
      ValidateEntry();
      if(providers==null || fiveHourReserve<0 || fiveHourReserve>99 || weekReserve<0 || weekReserve>99 ||
        officialModels==null || !officialModels.All(Site.ValidModel) ||
        providers.Any(x=>x==null || !Site.ValidId(x.id) || !Site.ValidEndpoint(x.baseUrl) || x.models==null || !x.models.All(Site.ValidModel)) ||
        providers.Select(x=>x.id).Distinct(StringComparer.OrdinalIgnoreCase).Count()!=providers.Count)
        throw new InvalidDataException("站点或预留额度配置无效。");
      if(mode!="auto" && mode!="official" && !providers.Any(s=>s.id==mode && !s.disabled))mode="official";
    }
  }
  public class Period { public double used; public int mins; public long reset; }
  public class Quota {
    public Period[] windows;
    public long updated,until;
    public string reason;
    public bool scoped,pending;
    public int[] triggered;
  }
  public class QuotaCheck { public int id; public long finished; public bool ok; }
  public enum RefreshStatus { Idle, Reading, Updated, Failed }
  public class Activity { public string site,kind,route; public int code; public long at; }
  public class Pause {public string id; public long until;}
  public class State {
    public bool ready,listening,desktop,external,nativeProvider,detached,unavailable;
    public int pid,controller,imports,revision;
    public string mode,phase;
    public string login;
    public Activity last;
    public Quota quota;
    public QuotaCheck quotaCheck;
    public string[] usable,unlinked;
    public Pause[] paused;
    public IEnumerable<string> AutoSites(Settings cfg) {
      return cfg.providers.Where(p=>!p.disabled && !p.excludeFromAuto && usable!=null && usable.Contains(p.id)).Select(p=>p.id);
    }
    public bool CanSelect() {return ready && !detached && !external && !unavailable && login=="chatgpt";}
    public RefreshStatus QuotaStatus(long now) {
      if(quotaCheck==null || !ready || unavailable || detached)return RefreshStatus.Idle;
      long end=quotaCheck.finished;
      if(end==0)return RefreshStatus.Reading;
      if(!quotaCheck.ok)return quota==null || quota.updated<=end?RefreshStatus.Failed:RefreshStatus.Idle;
      return now>=end && now-end<3?RefreshStatus.Updated:RefreshStatus.Idle;
    }
  }
  // Keep notifications local to this tray session. A poll, mode change or
  // brief loss of readings must not restart an ongoing warning.
  sealed class QuotaAlerts {
    long fiveHour,week,scopedUntil;
    bool exhausted,scopedExhausted;
    static bool Fresh(Quota q,long now) {
      return q.windows!=null && q.updated>0 && q.updated<=now && now-q.updated<180;
    }
    static string CheckWindow(Quota q,long now,int minutes,int reserve,ref long warnedUntil) {
      if(reserve==0){warnedUntil=0;return null;}
      if(!Fresh(q,now))return null;
      var w=Array.Find(q.windows,p=>p!=null && p.mins==minutes);
      if(w==null || !(w.used>=0 && w.used<=100) || (w.reset!=0 && w.reset<=now))return null;
      if(100-w.used>reserve){warnedUntil=0;return null;}
      if(q.scoped || q.until<=now)return null;
      // Use the worker's per-window freshness decision. A fresh five-hour
      // reading alone must never revive an old weekly percentage.
      if(q.reason!="exhausted" && (q.reason!="reserve" || q.triggered==null || !q.triggered.Contains(minutes)))return null;
      bool repeat=warnedUntil>now;
      warnedUntil=w.reset!=0?w.reset:long.MaxValue;
      if(repeat || q.reason=="exhausted")return null;
      return (minutes==300?"5 小时":"每周")+"额度剩余 "+(100-w.used).ToString("0.##")+"%";
    }
    public string Update(State state,Settings cfg,long now) {
      if(!cfg.quotaAlerts || state==null || !state.ready || !state.CanSelect() || state.mode!=cfg.mode || state.quota==null)return null;
      var q=state.quota;
      var five=CheckWindow(q,now,300,cfg.fiveHourReserve,ref fiveHour);
      var weekly=CheckWindow(q,now,10080,cfg.weekReserve,ref week);
      string message;
      if(q.scoped && q.until>now && (q.reason=="reserve" || q.reason=="exhausted")) {
        bool spent=q.reason=="exhausted";
        bool repeat=now<scopedUntil && (!spent || scopedExhausted);
        scopedUntil=q.until;
        scopedExhausted=spent;
        if(repeat)return null;
        message=spent?"当前模型的官方额度已用尽。":"当前模型的官方额度已到预留线。";
      } else if(q.reason=="exhausted" && q.until>now) {
        if(exhausted)return null;
        exhausted=true;
        message="官方订阅额度已用尽。";
      } else {
        if(exhausted && Fresh(q,now) &&
           q.windows.Any(w=>w!=null && w.used>=0 && w.used<100 && (w.reset==0 || w.reset>now)))
          exhausted=false;
        if(five==null && weekly==null)return null;
        message=(five!=null && weekly!=null?five+"，"+weekly:five??weekly)+"，已到预留线。";
      }
      if(state.mode=="official")return message+(cfg.HasModels()?"普通模型仅使用官方订阅。":"当前仅使用官方订阅。");
      if(state.mode!="auto")return message+"当前已固定备用站点。";
      if(state.AutoSites(cfg).Any())return message+"自动模式将尝试备用 API，按站点计费。";
      return message+"无可自动选择的站点，"+(cfg.strictReserve?"已暂停推理。":"仍使用官方订阅。");
    }
  }
  public class Discovery {
    public List<Site> sites;
    public string provider;
    public bool official,custom;
    public int omitted;
    public const string ProviderHelp="正在使用其他服务商，Relay 不会更改它。要启用订阅切换，请先在 Codex 中选择 OpenAI 并使用 ChatGPT 登录。";
    public const string LoginHelp="请先在 Codex 中使用 ChatGPT 登录。API Key 登录无法使用订阅，Relay 不会替你切换账号。";
  }
  // Auto-reset events carry no data. Always re-read the latest atomically
  // replaced file, even if several writes were coalesced into one signal.
  sealed class Notification : IDisposable {
    readonly EventWaitHandle handle;
    readonly RegisteredWaitHandle wait;
    public Notification(string name,Action changed) {
      handle=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+name);
      wait=ThreadPool.RegisterWaitForSingleObject(handle,(s,t)=>{
        try {changed();} catch(InvalidOperationException) { /* dispatcher closed */ }
      },null,Timeout.Infinite,false);
    }
    public void Dispose(){wait.Unregister(null);handle.Dispose();}
  }
  static class Local {
    public const string Version="1.24.4";
    public static string ExitHelp(bool follow) {
      return "退出 Relay 并恢复 Codex 直连？\n\n已发出的请求会继续完成。站点模型和自动切站将暂停。\n"+
        (follow?"下次启动 Codex 时自动接入。":"下次需手动接入 Relay。");
    }
    public static readonly string Root=AppDomain.CurrentDomain.BaseDirectory;
    public static readonly string Config=Path.Combine(Root,"settings.json");
    public static readonly string Status=Path.Combine(Root,"runtime.json");
    public static readonly string Scope=Follow.Scope;
    public static string CodexConfig {get{return Follow.ConfigPath;}}
    public static long Now {get{return DateTimeOffset.UtcNow.ToUnixTimeSeconds();}}
    public static bool HasConnections(int port) {
      return System.Net.NetworkInformation.IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpConnections()
        .Any(t=>t.LocalEndPoint.Port==port && t.State==System.Net.NetworkInformation.TcpState.Established);
    }
    public static string Serialize(object value) {return new JavaScriptSerializer().Serialize(value);}
    public static T Parse<T>(string data) {return new JavaScriptSerializer().Deserialize<T>(data);}
    public static T Read<T>(string path) {
      using(var file=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read|FileShare.Delete))
      using(var reader=new StreamReader(file,Encoding.UTF8))return Parse<T>(reader.ReadToEnd());
    }
    public static Settings Load() {
      var settings=Read<Settings>(Config);
      settings.Validate();
      return settings;
    }
    public static void Atomic(string path,string value) {
      var tmp=path+"."+Guid.NewGuid().ToString("N")+".new";
      try {
        File.WriteAllText(tmp,value,new UTF8Encoding(false));
        if(File.Exists(path))File.Replace(tmp,path,null);
        else File.Move(tmp,path);
      } finally {if(File.Exists(tmp))File.Delete(tmp);}
    }
    public static bool Signal(string suffix) {
      EventWaitHandle e;
      if(!EventWaitHandle.TryOpenExisting(Scope+suffix,out e))return false;
      using(e)return e.Set();
    }
    public static bool Running(){return Follow.Busy("");}
    public static bool PanelOpen(){return Follow.Busy(".panel");}
    public static void SelectMode(string id) {
      Change(cfg=>{
        var state=Read<State>(Status);
        if(!state.CanSelect() || !Entry.Owned(cfg))
          throw new IOException("Relay 尚未接入，请先检查 ChatGPT 登录和默认服务商。");
        if(id!="auto" && id!="official" && (state.usable==null || !state.usable.Contains(id) ||
             !cfg.providers.Any(p=>p.id==id && !p.disabled)))
          throw new IOException("站点已停用或密钥不可用，请刷新后重试。");
        cfg.mode=id;
      });
    }
    public static void Change(Action<Settings> edit,bool direct=false) {
      using(var m=new Mutex(false,Scope+".settings")) {
        try {if(!m.WaitOne(150))throw new IOException("设置正忙，请稍后重试。");}
        catch(AbandonedMutexException){}
        try {
          var cfg=Load();
          edit(cfg);
          cfg.Validate();
          EventWaitHandle changed;
          if(!EventWaitHandle.TryOpenExisting(Scope+".configure",out changed)) {
            if(!direct || Entry.Owned(cfg))throw new IOException("托盘服务未运行，请重新打开 Codex Relay。");
            Atomic(Config,Serialize(cfg));
            return;
          }
          using(changed) {
            Atomic(Config,Serialize(cfg));
            changed.Set();
          }
        } finally {m.ReleaseMutex();}
      }
    }
    public static string Proxy() {
      const string path=@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Internet Settings";
      try {
        if(Convert.ToInt32(Registry.GetValue(path,"ProxyEnable",0))!=1)return "";
        string p=(Registry.GetValue(path,"ProxyServer","")??"").ToString().Trim();
        if(p.Contains("=")) {
          string part=p.Split(';').FirstOrDefault(x=>x.StartsWith("https=",StringComparison.OrdinalIgnoreCase));
          if(part==null)return "";
          p=part.Substring(6);
        }
        if(!p.Contains("://"))p="http://"+p;
        Uri u;
        if(Uri.TryCreate(p,UriKind.Absolute,out u) && (u.Scheme=="http"||u.Scheme=="https") && u.UserInfo=="")
          return u.GetLeftPart(UriPartial.Authority);
      }catch{}
      return "";
    }
    public static ProcessStartInfo Hidden(string file,string args) {
      var psi=new ProcessStartInfo(file,args){UseShellExecute=false,CreateNoWindow=true,WorkingDirectory=Root,
        RedirectStandardOutput=true,RedirectStandardError=true,StandardOutputEncoding=Encoding.UTF8,StandardErrorEncoding=Encoding.UTF8};
      foreach(string key in new[]{"NODE_OPTIONS","NODE_PATH","NODE_TLS_REJECT_UNAUTHORIZED","NODE_USE_ENV_PROXY","NODE_EXTRA_CA_CERTS"})
        psi.EnvironmentVariables.Remove(key);
      return psi;
    }
    public static string Run(string file,string args,int seconds,object input=null) {
      var psi=Hidden(file,args);
      psi.RedirectStandardInput=input!=null;
      using(var process=Process.Start(psi)) {
        var output=process.StandardOutput.ReadToEndAsync();
        var error=process.StandardError.ReadToEndAsync();
        if(input!=null) {
          var bytes=Encoding.UTF8.GetBytes(Serialize(input));
          using(var stream=process.StandardInput.BaseStream)stream.Write(bytes,0,bytes.Length);
        }
        if(!process.WaitForExit(seconds*1000)) { process.Kill();throw new IOException("本机检查超时。"); }
        if(process.ExitCode!=0)throw new IOException("本机检查失败。请检查登录和配置文件。");
        // Codex prints login status on stderr. Keep diagnostics out of JSON.
        return (input==null && String.IsNullOrWhiteSpace(output.Result)?error.Result:output.Result).Trim().TrimStart('\uFEFF');
      }
    }
    public static Discovery Scan(string node,string root) {
      string file=Path.Combine(root,@"src\discover.mjs");
      return Parse<Discovery>(Run(node,"\""+file+"\"",12));
    }
    public static string FindCodex() {
      string running=Follow.DesktopCli();
      if(File.Exists(running))return running;
      var ps=Path.Combine(Environment.SystemDirectory,@"WindowsPowerShell\v1.0\powershell.exe");
      string script="[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation";
      string dir=Run(ps,"-NoLogo -NoProfile -NonInteractive -Command \""+script+"\"",15);
      string file=Path.Combine(dir,@"app\resources\codex.exe");
      if(dir.Length==0 || !File.Exists(file))throw new IOException("请先安装 Windows 版 Codex 桌面应用。");
      return file;
    }
  }
}
