using System;
using System.Diagnostics;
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
    readonly Func<string> findCodex;
    readonly int self=Process.GetCurrentProcess().Id;
    readonly Gateway gate;
    readonly Notification changes;
    Settings cfg;
    Process child;
    State state=new State();
    int failures;
    string pipe,proxy,published,resolvedCodex;
    DateTime retry,heard,nextProbe,nextConfigCheck,nextLookup,stamp;
    bool closing,desktop,detached,waitingForInstall,locating;
    public bool Retiring {get;private set;}
    public bool Drained {get{return Retiring && !desktop && gate.Connections==0;}}
    public bool Detached {get{return detached;}}
    public bool InUse {get{return gate.Connections!=0;}}
    public State Current {get{return state;}}
    public Settings Config {get{return cfg;}}
    public Host(Control control,Func<bool> detector,int drainSeconds=30,double probeSeconds=3,bool installing=false,Func<string> lookup=null) {
      policy=new Lifetime(drainSeconds);
      this.probeSeconds=probeSeconds;
      dispatcher=control;
      detect=detector;
      findCodex=lookup??Local.FindCodex;
      cfg=Local.Load();
      gate=new Gateway(cfg.port,()=>dispatcher.BeginInvoke(new Action(()=>Tick(true))));
      changes=new Notification(".configure",()=>dispatcher.BeginInvoke(new Action(()=>{
        Reload();
        if(!closing && child==null && !Retiring)Tick(true);
      })));
      if(!String.IsNullOrEmpty(cfg.configPath)) {
        detached=true;
        try {
          if(!String.Equals(cfg.configPath,Local.CodexConfig,StringComparison.OrdinalIgnoreCase))
            Entry.Detach(cfg,Local.Root,false);
          else if(Entry.Owned(cfg))detached=false;
          else if(installing)waitingForInstall=true;
          else if(File.Exists(Path.Combine(Local.Root,"resume-on-start")))Resume();
        }catch{}
      }
      Tick(false);
    }
    public void Suspend(bool exiting,bool resumeOnStart) {
      Entry.Detach(cfg,Local.Root,resumeOnStart);
      waitingForInstall=false;detached=true;Retiring=exiting;
      if(exiting)try{desktop=detect();}catch{}
      Configure();Publish();
    }
    public void Resume() {
      if(!File.Exists(cfg.executable))cfg.executable=resolvedCodex=findCodex();
      Entry.Connect(cfg,Local.Root);
      waitingForInstall=false;detached=false;Retiring=false;
      Refresh();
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
      if(!force && published!=null && state.phase==phase && state.desktop==desktop && state.detached==detached)return;
      // state.mode is the worker's acknowledgement, not the requested setting.
      state.controller=self;state.listening=true;state.desktop=desktop;
      state.detached=detached;
      state.phase=phase;
      var json=Local.Serialize(state);
      if(json==published)return;
      try {Local.Atomic(Local.Status,json);published=json;Local.Signal(".published");}
      catch(IOException){published=null;}
      catch(UnauthorizedAccessException){published=null;}
    }
    void Write(object obj) {
      if(child==null)return;
      try {
        var bytes=Encoding.UTF8.GetBytes(Local.Serialize(obj)+"\n");
        child.StandardInput.BaseStream.Write(bytes,0,bytes.Length);
        child.StandardInput.BaseStream.Flush();
      }catch {StopWorker();}
    }
    // Store app upgrades change the CLI path. A failed discovery must not
    // block the tray or start another PowerShell process on every click.
    async void LocateCodex() {
      if(locating || DateTime.UtcNow<nextLookup)return;
      locating=true;
      try {
        resolvedCodex=await System.Threading.Tasks.Task.Run(findCodex);
        if(!closing && !File.Exists(cfg.executable))Configure();
      } catch {nextLookup=DateTime.UtcNow.AddSeconds(60);}
      finally {locating=false;}
    }
    void Configure() {
      if(child==null)return;
      if(!File.Exists(cfg.executable)) {
        if(File.Exists(resolvedCodex))cfg.executable=resolvedCodex;
        else LocateCodex();
      }
      proxy=Proxy();
      stamp=File.GetLastWriteTimeUtc(Local.CodexConfig);
      if(!detached && !String.IsNullOrEmpty(cfg.configPath)) {
        try {detached=!Entry.Owned(cfg);} catch {detached=true;}
      }
      var sites=cfg.providers.Select(p=>new {p.id,p.baseUrl,p.envKey,p.imported,p.inline,disabled=detached||p.disabled,key=detached?"":p.ReadKey()}).ToArray();
      Write(new {command="configure",mode=detached?"official":cfg.mode,cfg.port,cfg.prefix,proxy,pipe,cfg.executable,
        cfg.fiveHourReserve,cfg.weekReserve,cfg.strictReserve,providers=sites});
    }
    public void Reload() {
      if(closing)return;
      try {
        cfg=Local.Load();
        if(waitingForInstall && Entry.Owned(cfg)){waitingForInstall=false;detached=false;}
        Configure();Publish();
      } catch { /* retain the last valid configuration */ }
    }
    public void Refresh() {
      Reload();
      if(child==null)Tick(true); else Write(new {command="refresh"});
    }
    void StopWorker() {
      gate.Target=null;
      var proc=child;
      child=null;
      // Keep only the last known availability flags while idle. A new worker
      // reloads credentials and verifies the active account before dispatch.
      state.ready=false;state.pid=0;state.paused=null;state.mode=null;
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
              state=update;
              if(!detached && (state.external || state.login=="api" || state.login=="signedOut")) {
                try {Suspend(false,false);} catch {detached=true;Configure();}
              }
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
        if(waitingForInstall)try {
          if(Entry.Owned(cfg)) {
            waitingForInstall=false;
            detached=false;Configure();Publish();
          }
        }catch{}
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
        if(proxy!=Proxy() || stamp!=File.GetLastWriteTimeUtc(Local.CodexConfig))Configure();
        else {
          if(!File.Exists(cfg.executable))LocateCodex();
          if((now-heard).TotalSeconds>=12)Write(new {command="ping"});
        }
      }
      Publish(false);
    }
    public void Dispose() {
      closing=true;changes.Dispose();gate.Dispose();StopWorker();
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
      if(Local.Signal(".activate"))return;
      Process.Start(new ProcessStartInfo(Application.ExecutablePath,"--panel"){UseShellExecute=false,WorkingDirectory=Local.Root}).Dispose();
    }
    static void ChangeMode(Host host,string mode) {
      if(host.Detached)return;
      try {Local.SelectMode(mode);}
      catch(Exception e) {
        Local.Signal(".refresh");
        MessageBox.Show(e is IOException?e.Message:"请检查登录和配置。","Codex Relay");
      }
    }
    static void Resume(Host host) {
      try {host.Resume();}
      catch(Exception e){MessageBox.Show(e is IOException?e.Message:"请检查登录和 Codex 配置。","Codex Relay");}
    }
    static void Retire(Host host,bool manual) {
      if(manual && MessageBox.Show("移除 Relay 的本机入口并退出？重新启动 Relay 可再次接入。\n\n若 Codex 仍在运行，旧会话将仅转发至官方，直到 Codex 完全退出。已开始的请求将继续完成。",
        "Codex Relay",MessageBoxButtons.OKCancel,MessageBoxIcon.Information)!=DialogResult.OK)return;
      try {host.Suspend(true,manual);Local.Signal(".closePanel");}
      catch {MessageBox.Show("无法安全恢复配置，Relay 会继续运行。请检查 config.toml 后重试。","Codex Relay");}
    }
    static void BuildMenu(ContextMenuStrip menu,Host host) {
      while(menu.Items.Count>0)menu.Items[0].Dispose();
      menu.Items.Add("打开 Codex Relay",null,(s,e)=>ShowPanel());
      menu.Items.Add(new ToolStripSeparator());
      if(host.Detached) {
        menu.Items.Add(host.Retiring?"已直连 · 等待 Codex 退出":"已暂停 · 请检查登录及服务商").Enabled=false;
        menu.Items.Add("检查并重新接入",null,(s,e)=>Resume(host));
        if(!host.Retiring)menu.Items.Add("退出并恢复直连",null,(s,e)=>Retire(host,true));
        return;
      }
      Action<string,string,bool> item=(id,title,enabled)=>{
        var entry=new ToolStripMenuItem(title){Checked=(host.Current.mode??host.Config.mode)==id,Enabled=enabled && host.Current.CanSelect()};
        entry.Click+=(s,e)=>ChangeMode(host,id);
        menu.Items.Add(entry);
      };
      item("auto","自动 · 官方优先",true);
      item("official","仅官方",true);
      foreach(var p in host.Config.providers) {
        bool ok=host.Current.usable!=null && host.Current.usable.Contains(p.id);
        item(p.id,"固定使用 "+p.id,ok);
      }
      menu.Items.Add(new ToolStripSeparator());
      var follow=new ToolStripMenuItem("跟随 Codex"){Checked=!host.Config.alwaysOn};
      follow.Click+=(s,e)=>{
        try {Local.Change(cfg=>cfg.alwaysOn=!cfg.alwaysOn);}
        catch {MessageBox.Show("无法保存设置，请稍后重试。","Codex Relay");}
      };
      menu.Items.Add(follow);
      menu.Items.Add("刷新额度与密钥",null,(s,e)=>host.Refresh());
      menu.Items.Add(new ToolStripSeparator());
      menu.Items.Add("退出并恢复直连",null,(s,e)=>Retire(host,true));
    }
    [STAThread] static void Main(string[] args) {
      if(args.Contains("--detach") || args.Contains("--stop")) {
        try {Entry.Detach(Local.Load(),Local.Root,false);Local.Signal(".closePanel");Local.Signal(".retire");}
        catch {Environment.ExitCode=2;}
        return;
      }
      foreach(var action in new[]{"refresh","official","retire","resume"}) {
        if(args.Contains("--"+action)){Local.Signal("."+action);return;}
      }
      ShellIcons.Identify();
      Mutex active;
      if(args.Contains("--panel") && Mutex.TryOpenExisting(Local.Scope,out active)) {
        active.Dispose();
        Dashboard.Open();return;
      }
      SetProcessDPIAware();
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      bool created;
      using(var mutex=new Mutex(true,Local.Scope,out created)) {
        if(!created){if(!args.Contains("--startup"))ShowPanel();return;}
        try {
          if(args.Contains("--startup") && !args.Contains("--installing") && !Entry.ShouldStart(Local.Load(),Local.Root))return;
          using(var stop=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".stop"))
          using(var official=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".official"))
          using(var refresh=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".refresh"))
          using(var retire=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".retire"))
          using(var resume=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".resume"))
          using(var control=new Control())
          using(var icon=ShellIcons.Tray())
          using(var menu=new ContextMenuStrip())
          using(var tray=new NotifyIcon{Icon=icon,Text="Codex Relay",ContextMenuStrip=menu,Visible=true})
          using(var timer=new System.Windows.Forms.Timer{Interval=500}) {
            var handle=control.Handle;
            using(var host=new Host(control,DesktopRunning,installing:args.Contains("--installing"))) {
              menu.Opening+=(s,e)=>{e.Cancel=false;BuildMenu(menu,host);};
              tray.MouseClick+=(s,e)=>{if(e.Button==MouseButtons.Left)ShowPanel();};
              timer.Tick+=(s,e)=>{
                if(stop.WaitOne(0) && !host.InUse){Application.ExitThread();return;}
                if(retire.WaitOne(0))Retire(host,false);
                if(resume.WaitOne(0))Resume(host);
                if(official.WaitOne(0))ChangeMode(host,"official");
                if(refresh.WaitOne(0))host.Refresh();
                host.Tick(false);
                if(host.Drained){Application.ExitThread();return;}
                string tip="Codex Relay · "+(host.Detached?"已直连":host.Current.phase=="sleep"?"待机":host.Current.ready?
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
