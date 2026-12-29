using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace CodexRelay {
  enum StopReason { Disconnect, UserExit, DesktopExit, NativeProvider, LoginChanged }

  sealed class Host : IDisposable {
    readonly Control dispatcher;
    readonly Func<bool> detect;
    readonly Func<string> findCodex;
    readonly int self=Process.GetCurrentProcess().Id;
    readonly Gateway gate;
    readonly Notification changes,refresh,viewQuota,closeIdle;
    Settings cfg;
    Func<bool> connectEntry;
    Process child;
    State state=new State();
    int failures,revision;
    string pipe,proxy,published,resolvedCodex;
    DateTime retry,heard,nextConfigCheck,nextLookup,stamp,lastUse;
    bool closing,desktop,detached,waitingForInstall,locating;
    public bool Retiring {get;private set;}
    public bool ModelsOnly {get;private set;}
    public bool Drained {get{return Retiring && !InUse;}}
    public bool Detached {get{return detached;}}
    public bool InUse {get{return gate.Connections!=0;}}
    public State Current {get{return state;}}
    public Settings Config {get{return cfg;}}
    // Caller holds the controller mutex. Setup owns its own rollback and may
    // be replacing settings, so never touch an entry during that transaction.
    public static void RecoverEntry() {
      try {
        bool idle;
        using(var setup=new Mutex(true,Local.Scope+".Setup",out idle)) {
          if(!idle)return;
          var saved=Local.Read<Settings>(Local.Config);
          if(String.Equals(Entry.PathFor(saved),Local.CodexConfig,StringComparison.OrdinalIgnoreCase))
            Entry.Detach(saved);
        }
      }catch { /* An unverified or concurrently edited entry is left alone. */ }
    }
    bool CanResume(Settings requested) {
      var latest=Local.Load();
      return latest.alwaysOn==requested.alwaysOn && Entry.Endpoint(latest)==Entry.Endpoint(requested) &&
        String.Equals(Entry.PathFor(latest),Local.CodexConfig,StringComparison.OrdinalIgnoreCase) && Follow.Due(ModelsOnly || requested.alwaysOn);
    }
    public Host(Control control,Func<bool> detector,bool installing=false,Func<string> lookup=null,bool connect=false,bool resuming=false,bool modelsOnly=false) {
      dispatcher=control;
      detect=detector;
      findCodex=lookup??Local.FindCodex;
      cfg=Local.Load();
      ModelsOnly=modelsOnly;
      if(modelsOnly && !cfg.HasModels())throw new IOException("没有配置可保留的模型。");
      if(installing)lastUse=DateTime.UtcNow;
      if(!String.Equals(Entry.PathFor(cfg),Local.CodexConfig,StringComparison.OrdinalIgnoreCase))
        throw new IOException("Codex 配置目录已更改，未启动网关。");
      if(connect) {
        if(resuming && !Follow.Due(ModelsOnly || cfg.alwaysOn))throw new IOException("自动启动已取消。");
        var requested=cfg;
        var commit=Entry.PrepareConnection(requested,findCodex,resuming);
        resolvedCodex=requested.executable;
        connectEntry=()=>{
          if(!resuming)return commit();
          if(!CanResume(requested))return false;
          if(commit())return true;
          // Codex can save its own preferences during launch. Recheck the
          // new file, login and consent once without starting another worker.
          var retryCommit=Entry.PrepareConnection(requested,findCodex,true);
          return CanResume(requested) && retryCommit();
        };
        detached=waitingForInstall=true;
      } else if(!Entry.Owned(cfg)) {
        if(!installing)throw new IOException("本机入口已移除。");
        detached=waitingForInstall=true;
      }
      gate=new Gateway(cfg.port,()=>dispatcher.BeginInvoke(new Action(()=>{if(child==null)Tick();})));
      changes=Listen(".configure",()=>{
        Reload();
        if(child==null)Tick();
      });
      refresh=Listen(".refresh",()=>Refresh());
      viewQuota=Listen(".viewQuota",()=>Refresh(false));
      closeIdle=Listen(".closeIdle",()=>Write(new {command="closeIdle"}));
      try {Tick();}catch{Dispose();throw;}
    }
    Notification Listen(string name,Action action) {
      return new Notification(name,()=>dispatcher.BeginInvoke(action));
    }
    // Switch the worker in place first. A live stream can finish on its
    // original connection without delaying new official-only requests.
    public void KeepModels(bool keep) {
      if(Retiring || detached || !Entry.Owned(cfg))throw new IOException("模型入口已断开。");
      if(keep) {
        if(!Local.Load().HasModels())throw new IOException("请先配置要保留的模型。");
        Follow.Disable(Local.Root);
        Local.Atomic(Local.ModelFile,"1");
      } else File.Delete(Local.ModelFile);
      ModelsOnly=keep;
      if(keep){Reload();Write(new {command="closeIdle"});}
      else Refresh();
    }
    public bool Suspend(StopReason reason=StopReason.Disconnect) {
      if(Retiring)return true;
      // A missing wait helper must never prevent the user from exiting or
      // leave Codex pointing to a stopped gateway.
      bool owned=Entry.Detach(cfg);
      bool ok=true;
      try {
        if(ModelsOnly)File.Delete(Local.ModelFile);
        // A native provider switch can remove our URL in the same save.
        // Removing only the URL is an explicit disconnect.
        if(!ModelsOnly && reason!=StopReason.Disconnect && (owned || reason==StopReason.NativeProvider) &&
           !cfg.alwaysOn && !Local.Load().alwaysOn)Follow.Arm(reason==StopReason.UserExit);
        else Follow.Disable(Local.Root);
      } catch {ok=false;}
      BeginDrain();
      return ok;
    }
    public void EndSession() {
      // Only after Windows confirms logoff/shutdown. Do not wait for a
      // worker, scan providers or start a watcher while the session ends.
      if(closing || Retiring)return;
      closing=Retiring=true;
      try {
        if(Entry.Detach(cfg))Follow.OnNextLogin(ModelsOnly || cfg.alwaysOn);
      } catch { /* On a locked config the normal owned-entry startup still works. */ }
      gate.Dispose();
    }
    void BeginDrain() {
      if(Retiring)return;
      waitingForInstall=false;detached=Retiring=true;
      // Stop accepting new clients. Existing streams keep their original
      // destination until they finish. Never redirect stale threads to OpenAI.
      gate.Dispose();
      Write(new {command="drain"});
      state=new State{detached=true};
      Publish();
    }
    void Publish(bool force=true) {
      if(closing)return;
      string phase=Retiring?"draining":state.ready?"running":child!=null?"starting":ModelsOnly?"idle":"retry";
      if(!force && published!=null && state.phase==phase && state.desktop==desktop && state.detached==detached)return;
      // state.mode is the worker's acknowledgement, not the requested setting.
      state.controller=self;state.listening=!Retiring;state.desktop=desktop;
      state.detached=detached;
      state.modelsOnly=ModelsOnly;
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
      if(child==null || Retiring)return;
      if(!File.Exists(cfg.executable)) {
        if(File.Exists(resolvedCodex))cfg.executable=resolvedCodex;
        else LocateCodex();
      }
      proxy=Local.Proxy();
      stamp=File.GetLastWriteTimeUtc(Local.CodexConfig);
      // The worker validates the parsed TOML, including the active profile.
      // A locked or half-written file cannot authorize a permanent detach.
      var sites=cfg.providers.Where(p=>!ModelsOnly || p.models.Length!=0).Select(p=>p.Worker(waitingForInstall)).ToArray();
      Write(new {command="configure",revision=++revision,mode=cfg.mode,modelsOnly=ModelsOnly,waitingForInstall,cfg.port,cfg.prefix,proxy,pipe,cfg.executable,
        cfg.fiveHourReserve,cfg.weekReserve,cfg.strictReserve,cfg.codexIm,cfg.officialModels,providers=sites});
    }
    public void Reload() {
      if(closing || Retiring)return;
      try {
        cfg=Local.Load();
        if(waitingForInstall && connectEntry==null && Entry.Owned(cfg)){waitingForInstall=false;detached=false;}
        Configure();Publish();
      } catch { /* retain the last valid configuration */ }
    }
    public void Refresh(bool manual=true) {
      if(closing || Retiring)return;
      if(manual)Reload();
      else if(detached || !state.ready || state.unavailable)return;
      if(child==null)Tick(); else Write(new {command="refresh",manual});
    }
    void StopWorker() {
      gate.Target=null;
      var proc=child;
      child=null;
      state.ready=false;state.pid=0;state.paused=null;state.mode=null;state.quota=null;state.quotaCheck=null;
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
            if(closing || Retiring || child!=proc)return;
            try {
              var update=Local.Parse<State>(e.Data);
              if(update.pid!=proc.Id || !update.ready || update.revision!=revision)return;
              heard=DateTime.UtcNow;
              failures=0;
              if(connectEntry!=null) {
                // Publish only after the forwarding process has opened its pipe.
                bool connected;
                try {connected=connectEntry();}catch {connected=false;}
                // A provider change during startup must not consume the
                // user's follow request. The watcher will read the new file.
                if(connected || cfg.alwaysOn || ModelsOnly)
                  try {Follow.Disable(Local.Root);} catch { /* Keep serving a published entry. */ }
                if(!connected){BeginDrain();return;}
                connectEntry=null;
                detached=waitingForInstall=false;
                Configure();
                return;
              }
              if(update.last==null)update.last=state.last;
              state=update;
              if(!detached && (state.external || state.login=="api" || state.login=="signedOut")) {
                try {Suspend(!state.external?StopReason.LoginChanged:
                  state.nativeProvider?StopReason.NativeProvider:StopReason.Disconnect);}
                catch {state.unavailable=true;Publish();}
                return;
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
    public void Tick() {
      if(closing)return;
      if(Retiring){Publish(false);return;}
      var now=DateTime.UtcNow;
      if(!ModelsOnly)try {desktop=detect();}catch{}
      if(ModelsOnly && !waitingForInstall && !InUse && (now-lastUse).TotalSeconds>=30) {
        // Keep only the loopback listener. A new connection wakes the
        // worker through the existing bounded queue, without polling Codex.
        if(child!=null)StopWorker();
        Publish(false);
        return;
      }
      if(InUse || waitingForInstall)lastUse=now;
      if(waitingForInstall && connectEntry==null)try {
        if(Entry.Owned(cfg)) {
          waitingForInstall=false;
          detached=false;Configure();Publish();
        }
      }catch{}
      if(child!=null && (child.HasExited || ((now-heard).TotalSeconds>45 && gate.Connections==0)))StopWorker();
      if(child==null && now>=retry) {
        if(failures>=3) {
          try {
            if(waitingForInstall)BeginDrain();else Suspend();
            return;
          } catch { /* Cannot safely remove the entry. Keep retrying. */ }
        }
        retry=now.AddSeconds(Math.Min(24,1+failures*3));
        failures++;
        StartWorker();
      } else if(child!=null && stamp!=File.GetLastWriteTimeUtc(Local.CodexConfig)) {
        Configure();
      } else if(child!=null && now>=nextConfigCheck) {
        nextConfigCheck=now.AddSeconds(4);
        if(state.unavailable || proxy!=Local.Proxy())Configure();
        else {
          if(!File.Exists(cfg.executable))LocateCodex();
          if((now-heard).TotalSeconds>=12)Write(new {command="ping"});
        }
      }
      Publish(false);
    }
    public void Dispose() {
      closing=true;changes.Dispose();refresh.Dispose();viewQuota.Dispose();closeIdle.Dispose();gate.Dispose();StopWorker();
      try {File.Delete(Local.Status);Local.Signal(".published");} catch {}
    }
  }

  public static class Program {
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool AllowSetForegroundWindow(int pid);
    static Process panel;
    static void ShowPanel(bool warm=false,bool updates=false) {
      try {
        // The tray receives the click, but the preloaded WPF process owns
        // the window. Pass foreground permission to that process only.
        if(warm && Local.PanelOpen())return;
        if(!warm) {
          if(panel!=null && !panel.HasExited)AllowSetForegroundWindow(panel.Id);
          if(Local.Signal(updates?".updates":".activate"))return;
        }
        if(panel!=null)panel.Dispose();
      panel=Process.Start(new ProcessStartInfo(Path.Combine(Local.Root,"CodexRelay.exe"),warm?"--warm-panel":updates?"--updates":"--panel"){
          UseShellExecute=false,WorkingDirectory=Local.Root});
        if(!warm && panel!=null)AllowSetForegroundWindow(panel.Id);
      }catch {if(!warm)MessageBox.Show("无法打开面板，请检查安装文件。","Codex Relay");}
    }
    static void ChangeMode(Host host,string mode) {
      if(host.Detached)return;
      try {Local.SelectMode(mode);}
      catch(Exception e) {
        Local.Signal(".refresh");
        MessageBox.Show(e is IOException?e.Message:"请检查登录和配置。","Codex Relay");
      }
    }
    static void Retire(Host host,bool manual,bool resume=true) {
      bool keep=resume && host.Config.HasModels();
      if(manual && MessageBox.Show(keep?Local.ModelHelp:resume?Local.ExitHelp(!host.Config.alwaysOn):Local.DetachHelp,
        "Codex Relay",MessageBoxButtons.OKCancel,MessageBoxIcon.Information)!=DialogResult.OK)return;
      try {
        if(keep){host.KeepModels(true);Local.Signal(".closePanel");return;}
        bool ok=host.Suspend(resume?StopReason.UserExit:StopReason.Disconnect);
        Local.Signal(".closePanel");
        if(!ok)MessageBox.Show("已恢复直连，无法更新自动启动设置。请用安装包修复 Relay。","Codex Relay");
      }
      catch {MessageBox.Show("无法安全恢复配置，Relay 会继续运行。请检查 config.toml 后重试。","Codex Relay");}
    }
    internal static ContextMenuStrip CreateTrayMenu(NotifyIcon tray,Host host) {
      var menu=new ContextMenuStrip();
      tray.ContextMenuStrip=menu;
      // NotifyIcon positions the menu on right-button release, before Opening.
      // Finish layout on press so the first popup uses the current site list.
      tray.MouseDown+=(s,e)=>{
        if(e.Button!=MouseButtons.Right)return;
        menu.SuspendLayout();
        try {BuildMenu(menu,host);}
        finally {menu.ResumeLayout();}
      };
      return menu;
    }
    static void BuildMenu(ContextMenuStrip menu,Host host) {
      while(menu.Items.Count>0)menu.Items[0].Dispose();
      menu.Items.Add("打开 Codex Relay",null,(s,e)=>ShowPanel());
      menu.Items.Add(new ToolStripSeparator());
      if(host.Detached) {
        menu.Items.Add(host.Retiring?"等待进行中的请求结束…":"正在安装…").Enabled=false;
        return;
      }
      Action<string,string,bool> item=(id,title,enabled)=>{
        var entry=new ToolStripMenuItem(title){Checked=(host.Current.mode??host.Config.mode)==id,Enabled=enabled && host.Current.CanSelect()};
        entry.Click+=(s,e)=>ChangeMode(host,id);
        menu.Items.Add(entry);
      };
      if(host.Config.HasModels())menu.Items.Add("普通模型的推理方式").Enabled=false;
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
      var check=host.Current.QuotaStatus(Local.Now);
      menu.Items.Add(check==RefreshStatus.Reading?"正在刷新额度…":check==RefreshStatus.Failed?"重试刷新额度与密钥":"刷新额度与密钥",
        null,(s,e)=>host.Refresh()).Enabled=check!=RefreshStatus.Reading;
      string available=Updates.Hint().Available();
      menu.Items.Add(available==null?"检查更新…":"更新至 "+available+"…",null,(s,e)=>ShowPanel(updates:true));
      menu.Items.Add(new ToolStripSeparator());
      if(host.Config.HasModels()) {
        menu.Items.Add("保留模型并退出",null,(s,e)=>Retire(host,true));
        menu.Items.Add("完全退出并恢复直连",null,(s,e)=>Retire(host,true,false));
      } else menu.Items.Add("退出 Relay 并恢复直连",null,(s,e)=>Retire(host,true));
    }
    // The wait helper takes over the port when the controller is idle.
    // There is no second copy of routing logic or site credentials.
    static void StartModels() {
      using(Process.Start(new ProcessStartInfo(Path.Combine(Local.Root,Follow.Watcher),"--models"){
        UseShellExecute=false,WorkingDirectory=Local.Root,CreateNoWindow=true})){}
    }
    public static void RunModelService() {
      if(!SpinWait.SpinUntil(()=>!Local.Running(),5000) || !File.Exists(Local.ModelFile))return;
      Main(new[]{"--startup","--models"});
    }
    [STAThread] static void Main(string[] args) {
      if(args.Contains("--detach") || args.Contains("--stop")) {
        try {Follow.Disable(Local.Root);Entry.Detach(Local.Read<Settings>(Local.Config));File.Delete(Local.ModelFile);Local.Signal(".closePanel");Local.Signal(".retire");}
        catch {Environment.ExitCode=2;}
        return;
      }
      if(args.Contains("--follow-next") || args.Contains("--watch")) {
        try {
          var cfg=Local.Load();
          if(cfg.alwaysOn || Local.Running() || Entry.Owned(cfg) ||
              !String.Equals(Entry.PathFor(cfg),Local.CodexConfig,StringComparison.OrdinalIgnoreCase))throw new IOException();
          Follow.Arm(args.Contains("--follow-next"));
        }catch {Environment.ExitCode=2;}
        return;
      }
      foreach(var action in new[]{"refresh","official","retire"}) {
        if(args.Contains("--"+action)){Local.Signal("."+action);return;}
      }
      ShellIcons.Identify();
      if(args.Contains("--warm-panel")) {
        if(Local.Running())Dashboard.Open(true);
        return;
      }
      bool resuming=args.Contains("--follow"),installing=args.Contains("--installing");
      bool startup=resuming || args.Contains("--startup"),connect=resuming || args.Contains("--connect");
      bool helper=args.Contains("--models"),modelsOnly=helper || (installing && File.Exists(Local.ModelFile));
      if(!connect && !installing) {
        if(Local.Running()) {
          if(!startup && File.Exists(Local.ModelFile) && Local.Signal(".resume"))return;
          if(args.Contains("--panel") || args.Contains("--updates"))Dashboard.Open(updates:args.Contains("--updates"));
          else if(!startup)ShowPanel();
          return;
        }
        try {
          var cfg=Local.Load();
          bool owned=Entry.Owned(cfg);
          if(File.Exists(Local.ModelFile)) {
            if(startup && cfg.HasModels() && (owned || Follow.Due(true))) {
              if(!helper){StartModels();return;}
              if(!owned)connect=resuming=true;
            } else {
              File.Delete(Local.ModelFile);
              if(helper)return;
            }
          } else if(helper)return;
          if(!helper && owned && String.Equals(Entry.PathFor(cfg),Local.CodexConfig,StringComparison.OrdinalIgnoreCase)) {
            // Recover an orphaned endpoint at login without loading the
            // provider catalogue or starting a worker before the desktop.
            bool detach=!cfg.alwaysOn && Follow.Desktop()==0;
            if(!detach)try {detach=!Local.Scan(cfg.node,Local.Root).official;}
            catch(IOException) { /* The worker will retry an unreadable config. */ }
            if(detach) {
              if(Entry.Detach(cfg) && !cfg.alwaysOn)Follow.Arm(false);
              owned=false;
            }
          }
          if(!owned && !helper) {
            if(!cfg.alwaysOn && Follow.Pending(Local.Root)) {
              // Explicitly reopening Relay while using a native provider
              // resumes a previously paused follow, never a removed entry.
              if(!startup && !args.Contains("--panel") && Follow.Paused() && !Local.Scan(cfg.node,Local.Root).official)
                Follow.Arm(false);
              else Follow.Start(Local.Root);
            }
            if(!startup){Dashboard.Open(updates:args.Contains("--updates"));return;}
            if(!cfg.alwaysOn)return;
            if(!Follow.Due(true))return;
            connect=resuming=true;
          }
        } catch {
          bool primary;
          using(var recovery=new Mutex(true,Local.Scope,out primary))if(primary)Host.RecoverEntry();
          Environment.ExitCode=2;
          if(!startup)MessageBox.Show("无法启动本机入口。请检查 config.toml 和 Relay 设置。","Codex Relay");
          return;
        }
      }
      SetProcessDPIAware();
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      bool created;
      using(var mutex=new Mutex(true,Local.Scope,out created)) {
        if(!created){if(!startup && !connect)ShowPanel();return;}
        try {
          using(var stop=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".stop"))
          using(var official=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".official"))
          using(var retire=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".retire"))
          using(var pause=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".pause"))
          using(var resume=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".resume"))
          using(var control=new Control())
          using(var icon=ShellIcons.Tray())
          using(var tray=new NotifyIcon{Icon=icon,Text="Codex Relay"})
          using(var timer=new System.Windows.Forms.Timer{Interval=500}) {
            var handle=control.Handle;
            using(var host=new Host(control,()=>Follow.Desktop()!=0,installing:installing,connect:connect,resuming:resuming,modelsOnly:modelsOnly))
            using(var menu=CreateTrayMenu(tray,host)) {
              tray.Visible=!modelsOnly;
              var alerts=new QuotaAlerts();
              var updates=new UpdateSchedule();
              bool updateTip=false;
              var absent=new Stopwatch();
              // Load WPF only on intent. Hidden windows release themselves
              // after a short idle period and never run the gateway.
              var hover=new Stopwatch();
              tray.MouseMove+=(s,e)=>{
                if(host.Detached || !host.Current.ready || (hover.IsRunning && hover.ElapsedMilliseconds<15000))return;
                hover.Restart();ShowPanel(true);
              };
              // Let the shell finish dismissing the tray overflow before
              // asking the panel process to come to the front.
              tray.MouseClick+=(s,e)=>{
                if(e.Button==MouseButtons.Left)control.BeginInvoke(new Action(()=>ShowPanel()));
              };
              tray.BalloonTipClicked+=(s,e)=>ShowPanel(updates:updateTip);
              timer.Tick+=(s,e)=>{
                if(stop.WaitOne(0) && !host.InUse){Application.ExitThread();return;}
                if(retire.WaitOne(0))Retire(host,false,false);
                else if(pause.WaitOne(0))Retire(host,false);
                else if(resume.WaitOne(0) && host.ModelsOnly && !host.Detached) {
                  try {
                    host.KeepModels(false);
                    tray.Visible=true;
                    ShowPanel();
                  }catch {MessageBox.Show("无法恢复 Relay，请检查本机入口和配置。","Codex Relay");}
                }
                if(official.WaitOne(0))ChangeMode(host,"official");
                host.Tick();
                if(host.Drained){Application.ExitThread();return;}
                if(host.ModelsOnly) {
                  tray.Visible=false;
                  if(!helper && !host.Detached && !host.InUse && !Follow.Busy(".Setup")) {
                    try {StartModels();Application.ExitThread();}
                    catch {helper=true;} // Keep serving if the helper is unavailable.
                  }
                  return;
                }
                if(host.Config.alwaysOn || host.Detached || host.Current.desktop || Follow.Busy(".Setup"))absent.Reset();
                else if(!absent.IsRunning)absent.Start();
                else if(absent.ElapsedMilliseconds>=1500 && Follow.Desktop()==0) {
                  // Tolerate a quick app restart. Stop accepting new requests
                  // before waiting for the last active response to complete.
                  try {host.Suspend(StopReason.DesktopExit);Local.Signal(".closePanel");}
                  catch {absent.Restart();}
                }
                string warning=alerts.Update(host.Current,host.Config,Local.Now);
                if(warning!=null)try {
                  updateTip=false;
                  tray.ShowBalloonTip(9000,"Codex Relay · 额度提醒",warning,ToolTipIcon.Warning);
                }catch {}
                if(!host.Detached && host.Current.ready)updates.Tick(host.Config.checkUpdates,version=>{
                  if(host.Detached || !host.Config.checkUpdates)return;
                  updateTip=true;
                  tray.ShowBalloonTip(9000,"Codex Relay · 发现新版本 "+version,"点击查看更新内容，确认后才会下载并安装。",ToolTipIcon.Info);
                });
                string tip="Codex Relay · "+(host.Detached?"已直连":host.Current.ready?
                  (host.Config.HasModels()?"普通模型 · ":"")+(host.Config.mode=="auto"?"自动":host.Config.mode=="official"?"仅官方":host.Config.mode):"连接中");
                switch(host.Current.QuotaStatus(Local.Now)) {
                  case RefreshStatus.Reading:tip+=" · 正在刷新额度";break;
                  case RefreshStatus.Updated:tip+=" · 额度已更新";break;
                  case RefreshStatus.Failed:tip+=" · 额度刷新失败";break;
                }
                if(tray.Text!=tip)tray.Text=tip;
              };
              timer.Start();
              if(!startup && !connect)ShowPanel();
              SessionEndedEventHandler endSession=(s,e)=>host.EndSession();
              SystemEvents.SessionEnded+=endSession;
              try {Application.Run();}
              finally {SystemEvents.SessionEnded-=endSession;if(panel!=null)panel.Dispose();}
              timer.Stop();tray.Visible=false;
            }
          }
        }catch(Exception e){
          Environment.ExitCode=resuming && e is Entry.OtherProvider?Follow.WaitForProvider:2;
          if(!installing && !(e is Entry.OtherProvider))Host.RecoverEntry();
          if(resuming && !args.Contains("--follow"))try {Follow.Disable(Local.Root);}catch{}
          if(!startup)MessageBox.Show(e is IOException?e.Message:"未能启动网关，请检查配置和端口。","Codex Relay");
        }
      }
    }
  }
}
