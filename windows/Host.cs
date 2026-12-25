using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace CodexRelay {
  sealed class Host : IDisposable {
    readonly Control dispatcher;
    readonly Lifetime policy;
    readonly double probeSeconds;
    readonly Func<bool> detect;
    readonly int self=Process.GetCurrentProcess().Id;
    readonly Gateway gate;
    Settings cfg;
    Process child;
    State state=new State();
    int failures;
    string pipe,proxy,published;
    DateTime retry,heard,nextProbe,nextConfigCheck,stamp;
    bool closing,desktop;
    public State Current {get{return state;}}
    public Settings Config {get{return cfg;}}
    public Host(Control control,Func<bool> detector,int drainSeconds=30,double probeSeconds=3) {
      policy=new Lifetime(drainSeconds);
      this.probeSeconds=probeSeconds;
      dispatcher=control;
      detect=detector;
      cfg=Local.Load();
      gate=new Gateway(cfg.port,()=>dispatcher.BeginInvoke(new Action(()=>Tick(true))));
      Tick(false);
    }
    static string Proxy() {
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
    void Publish(bool force=true) {
      if(closing)return;
      string phase=state.ready?(desktop||cfg.alwaysOn?"running":gate.Connections>0?"serving":"cooldown"):
        child!=null?"starting":failures>0?"retry":"sleep";
      if(!force && published!=null && state.phase==phase && state.desktop==desktop && state.mode==cfg.mode)return;
      state.controller=self;state.listening=true;state.desktop=desktop;state.mode=cfg.mode;
      state.phase=phase;
      var json=Local.Serialize(state);
      if(json==published)return;
      try {Local.Atomic(Local.Status,json);published=json;} catch(IOException){published=null;}
    }
    void Write(object obj) {
      if(child==null)return;
      try {
        var bytes=Encoding.UTF8.GetBytes(Local.Serialize(obj)+"\n");
        child.StandardInput.BaseStream.Write(bytes,0,bytes.Length);
        child.StandardInput.BaseStream.Flush();
      }catch {StopWorker();}
    }
    void Configure() {
      if(child==null)return;
      if(!File.Exists(cfg.executable)) {
        try {cfg.executable=Local.FindCodex();} catch {}
      }
      proxy=Proxy();
      stamp=File.GetLastWriteTimeUtc(Local.CodexConfig);
      var sites=cfg.providers.Select(p=>new {p.id,p.baseUrl,p.envKey,p.imported,p.inline,p.disabled,key=p.ReadKey()}).ToArray();
      Write(new {command="configure",cfg.mode,cfg.port,cfg.prefix,proxy,pipe,cfg.executable,
        cfg.fiveHourReserve,cfg.weekReserve,cfg.strictReserve,providers=sites});
    }
    public void Reload() {
      try {cfg=Local.Load();Configure();Publish();} catch { /* retain the last valid configuration */ }
    }
    public void Refresh() {
      Reload();
      if(child==null)Tick(true); else Write(new {command="refresh"});
    }
    void StopWorker() {
      gate.Target=null;
      var proc=child;
      child=null;
      state.ready=false;state.pid=0;state.usable=null;state.totals=null;state.paused=null;
      if(proc!=null) {
        try {
          proc.StandardInput.Close();
          if(!proc.WaitForExit(1250))proc.Kill();
        } catch {}
        proc.Dispose();
      }
    }
    void StartWorker() {
      try {
        pipe="codex-relay-"+Guid.NewGuid().ToString("N");
        var psi=Local.Hidden(cfg.node,"--use-system-ca \"src\\worker.mjs\"");
        psi.RedirectStandardInput=true;
        foreach(var site in cfg.providers)
          if(!String.IsNullOrEmpty(site.envKey))psi.EnvironmentVariables.Remove(site.envKey);
        var proc=child=new Process {StartInfo=psi};
        proc.OutputDataReceived+=(s,e)=>{
          if(closing || String.IsNullOrEmpty(e.Data))return;
          try {dispatcher.BeginInvoke(new Action(()=>{
            if(closing || child!=proc)return;
            try {
              var update=Local.Parse<State>(e.Data);
              if(update.pid!=proc.Id || !update.ready)return;
              heard=DateTime.UtcNow;
              failures=0;
              if(update.last==null)update.last=state.last;
              if(update.connected==0)update.connected=state.connected;
              state=update;
              if(gate.Target==null)gate.Target=new WorkerLink(pipe,proc.Id);
              Publish();
            }catch{}
          }));}catch{}
        };
        proc.Start();proc.BeginOutputReadLine();proc.BeginErrorReadLine();
        heard=DateTime.UtcNow;
        Configure();
      }catch {StopWorker();}
    }
    public void Tick(bool manual) {
      if(closing)return;
      var now=DateTime.UtcNow;
      if(now>=nextProbe) {
        try {desktop=detect();}catch{}
        nextProbe=now.AddSeconds(probeSeconds);
      }
      bool need=policy.Need(now,desktop,cfg.alwaysOn,gate.Connections,manual);
      if(child!=null && (!need || child.HasExited || ((now-heard).TotalSeconds>45 && gate.Connections==0)))StopWorker();
      if(!need) {failures=0;retry=DateTime.MinValue;}
      else if(child==null && now>=retry) {
        retry=now.AddSeconds(Math.Min(24,1+failures*3));
        failures++;
        StartWorker();
      } else if(child!=null && now>=nextConfigCheck) {
        nextConfigCheck=now.AddSeconds(4);
        if(proxy!=Proxy() || stamp!=File.GetLastWriteTimeUtc(Local.CodexConfig) || !File.Exists(cfg.executable))Configure();
        else if((now-heard).TotalSeconds>=12)Write(new {command="ping"});
      }
      Publish(false);
    }
    public void Dispose() {
      closing=true;gate.Dispose();StopWorker();
      try {File.Delete(Local.Status);} catch {}
    }
  }

  static class Program {
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();
    static readonly int Session=Process.GetCurrentProcess().SessionId;
    static Process desktop;
    static bool DesktopRunning() {
      // Ignore unrelated ChatGPT packages and resources\codex.exe (including
      // short-lived quota clients). Keep running if the app lives in the tray.
      if(desktop!=null) {
        try { if(!desktop.HasExited)return true; } catch {}
        desktop.Dispose();desktop=null;
      }
      foreach(string name in new[]{"ChatGPT","Codex"}) {
        var all=Process.GetProcessesByName(name);
        try {
          foreach(var p in all) {
            try {
              if(p.SessionId!=Session)continue;
              string path=p.MainModule.FileName;
              if(path.IndexOf(@"\OpenAI.Codex_",StringComparison.OrdinalIgnoreCase)>=0 &&
                path.EndsWith(@"\app\"+name+".exe",StringComparison.OrdinalIgnoreCase)) {
                  desktop=p;return true;
                }
            }catch{}
          }
        } finally {foreach(var p in all)if(p!=desktop)p.Dispose();}
      }
      return false;
    }
    static void ShowPanel() {
      Process.Start(new ProcessStartInfo(Application.ExecutablePath,"--panel"){UseShellExecute=false,WorkingDirectory=Local.Root});
    }
    static void ChangeMode(string mode) {
      try {Local.Change(cfg=>cfg.mode=mode);}
      catch {MessageBox.Show("无法更新设置，请检查安装目录。","Codex Relay");}
    }
    static void BuildMenu(ContextMenuStrip menu,Host host) {
      while(menu.Items.Count>0)menu.Items[0].Dispose();
      menu.Items.Add("打开 Codex Relay",null,(s,e)=>ShowPanel());
      menu.Items.Add(new ToolStripSeparator());
      Action<string,string,bool> item=(id,title,enabled)=>{
        var entry=new ToolStripMenuItem(title){Checked=host.Config.mode==id,Enabled=enabled};
        entry.Click+=(s,e)=>ChangeMode(id);
        menu.Items.Add(entry);
      };
      item("auto","自动 · 官方优先",true);
      item("official","仅官方",true);
      foreach(var p in host.Config.providers) {
        bool ok=host.Current.usable!=null?host.Current.usable.Contains(p.id):!p.disabled && (p.inline||p.ReadKey()!="");
        item(p.id,"固定使用 "+p.id,ok);
      }
      menu.Items.Add(new ToolStripSeparator());
      var follow=new ToolStripMenuItem("跟随 Codex"){Checked=!host.Config.alwaysOn};
      follow.Click+=(s,e)=>Local.Change(cfg=>cfg.alwaysOn=!cfg.alwaysOn);
      menu.Items.Add(follow);
      menu.Items.Add("刷新额度与密钥",null,(s,e)=>host.Refresh());
    }
    [STAThread] static void Main(string[] args) {
      if(args.Contains("--panel")){Dashboard.Open();return;}
      foreach(var action in new[]{"stop","refresh","official"}) {
        if(args.Contains("--"+action)){Local.Signal("."+action);return;}
      }
      SetProcessDPIAware();
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      bool created;
      using(var mutex=new Mutex(true,Local.Scope,out created)) {
        if(!created){if(!args.Contains("--startup"))ShowPanel();return;}
        try {
          using(var stop=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".stop"))
          using(var official=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".official"))
          using(var refresh=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".refresh"))
          using(var configure=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".configure"))
          using(var control=new Control())
          using(var icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath))
          using(var menu=new ContextMenuStrip())
          using(var tray=new NotifyIcon{Icon=icon,Text="Codex Relay",ContextMenuStrip=menu,Visible=true})
          using(var timer=new System.Windows.Forms.Timer{Interval=500}) {
            var handle=control.Handle;
            using(var host=new Host(control,DesktopRunning)) {
              menu.Opening+=(s,e)=>{e.Cancel=false;BuildMenu(menu,host);};
              tray.MouseClick+=(s,e)=>{if(e.Button==MouseButtons.Left)ShowPanel();};
              timer.Tick+=(s,e)=>{
                if(stop.WaitOne(0)){Application.ExitThread();return;}
                if(official.WaitOne(0))ChangeMode("official");
                if(configure.WaitOne(0))host.Reload();
                if(refresh.WaitOne(0))host.Refresh();
                host.Tick(false);
                string tip="Codex Relay · "+(host.Current.phase=="sleep"?"待机":host.Current.ready?
                  (host.Config.mode=="auto"?"自动":host.Config.mode=="official"?"仅官方":host.Config.mode):"连接中");
                if(tray.Text!=tip)tray.Text=tip;
              };
              timer.Start();
              if(!args.Contains("--startup"))ShowPanel();
              Application.Run();
              timer.Stop();tray.Visible=false;
            }
          }
        }catch{if(!args.Contains("--startup"))MessageBox.Show("请检查配置及端口，或使用安装程序修复。","Codex Relay");}
      }
    }
  }
}
