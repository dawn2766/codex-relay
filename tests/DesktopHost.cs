using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace CodexRelay {
  static class DesktopTest {
    static Host host;
    static void Check(bool ok,string label) {
      if(!ok)throw new Exception(label);
      Console.WriteLine("OK  "+label);
    }
    static void Wait(Func<bool> condition,int max=6000) {
      var t=Stopwatch.StartNew();
      while(!condition()) {
        if(t.ElapsedMilliseconds>max)throw new Exception("Timeout, "+host.Current.phase+" connections="+host.InUse+" listening="+Listening());
        host.Tick();Application.DoEvents();Thread.Sleep(20);
      }
    }
    static void Delay(int ms) {var t=Stopwatch.StartNew();Wait(()=>t.ElapsedMilliseconds>=ms,ms+1000);}
    static void CheckTrayMenu() {
      // Exercise the framework's tray layout without moving the user's cursor.
      const BindingFlags flags=BindingFlags.Instance|BindingFlags.NonPublic;
      var down=typeof(NotifyIcon).GetMethod("OnMouseDown",flags);
      var show=typeof(ContextMenuStrip).GetMethod("ShowInTaskbar",flags);
      var area=Screen.PrimaryScreen.WorkingArea;
      int x=area.Right-80,y=area.Bottom-80;
      using(var tray=new NotifyIcon())
      using(var menu=Program.CreateTrayMenu(tray,host)) {
        menu.Opacity=0;
        Action open=()=>{
          down.Invoke(tray,new object[]{new MouseEventArgs(MouseButtons.Right,1,0,0,0)});
          show.Invoke(tray.ContextMenuStrip,new object[]{x,y});
          if(!menu.Visible || menu.Right!=x || menu.Bottom!=y)
            throw new Exception("Tray menu missed its anchor: "+menu.Bounds+" at "+x+","+y);
          menu.Close();
        };
        open();
        var first=menu.Bounds;
        var site=new Site{id=new string('W',20),models=new[]{"gpt-6"}};
        host.Config.providers.Add(site);
        open();
        Check(menu.Width>first.Width && menu.Height>first.Height,"tray menu grows above the same click");
        int exits=0;
        foreach(ToolStripItem item in menu.Items)if(item.Text.Contains("退出"))exits++;
        Check(exits==1 && menu.Items[menu.Items.Count-1].Text=="退出 Relay","one tray exit with custom models");
        host.Config.providers.Remove(site);
        open();
        Check(menu.Bounds==first,"tray menu returns to its first-open bounds");
      }
    }
    static Task<string> Probe() {
      return Task.Run(()=>{
        using(var sock=new TcpClient("127.0.0.1",host.Config.port)) {
          sock.ReceiveTimeout=4500;
          var stream=sock.GetStream();
          var data=Encoding.ASCII.GetBytes("GET /invalid HTTP/1.1\r\nHost: 127.0.0.1:"+host.Config.port+"\r\nConnection: close\r\n\r\n");
          stream.Write(data,0,data.Length);
          return new StreamReader(stream).ReadToEnd();
        }
      });
    }
    static bool Listening() {
      foreach(var p in System.Net.NetworkInformation.IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners())
        if(p.Port==host.Config.port)return true;
      return false;
    }
    static Task<bool> CanConnect() {
      return Task.Run(()=>{
        try {using(var client=new TcpClient("127.0.0.1",host.Config.port))return client.Connected;}
        catch(SocketException){return false;}
      });
    }
    static Task<string> SlowRequest() {
      return Task.Run(()=>{
        using(var client=new WebClient{Proxy=null}) {
          client.Headers.Add("Authorization","Bearer test-chat");
          client.Headers.Add("ChatGPT-Account-Id","test-account");
          client.Headers.Add("Originator","Codex Desktop");
          return client.UploadString(Entry.Endpoint(host.Config)+"/responses","{\"model\":\"gpt-6\",\"input\":\"test-slow-response\"}");
        }
      });
    }
    [STAThread] static int Main(string[] args) {
      if(args.Length>0 && args[0]=="login") {
        File.AppendAllText(Path.Combine(Local.Root,"login-count"),"1");
        Console.WriteLine(File.Exists(Path.Combine(Local.Root,"api"))?"Logged in using API key":"Logged in using ChatGPT");
        return 0;
      }
      if(args.Length>0 && args[0]=="app-server") {
        Console.ReadLine();
        Console.WriteLine(Local.Serialize(new {id=1,result=new {}}));
        Console.ReadLine();
        Console.ReadLine();
        if(File.Exists(Path.Combine(Local.Root,"api"))) {
          Console.WriteLine(Local.Serialize(new {id=2,result=new {account=new {type="apiKey"}}}));
          return 0;
        }
        var hold=Path.Combine(Local.Root,"hold-quota");
        bool fail=File.Exists(hold);
        Console.WriteLine(Local.Serialize(new {id=2,result=new {account=new {type="chatgpt"},
          workspaceRouting=fail?new {chatgptAccountId="test-account"}:null}}));
        Console.ReadLine();
        if(fail) {
          File.WriteAllText(Path.Combine(Local.Root,"reading-quota"),"1");
          for(int i=0;i<500 && File.Exists(hold);i++)Thread.Sleep(10);
          Console.WriteLine(Local.Serialize(new {id=3,error=new {code=-1}}));
          return 0;
        }
        int reset=File.Exists(Path.Combine(Local.Root,"short-quota"))?2:60;
        Console.WriteLine(Local.Serialize(new {id=3,result=new {accountId="test-account",ordinaryUsageAllowed=true,
          rateLimits=new {limitId="codex",primary=new {usedPercent=95,windowDurationMins=300,resetsAt=Local.Now+reset},
            secondary=new {usedPercent=98,windowDurationMins=10080,resetsAt=Local.Now+600}}}}));
        return 0;
      }
      try {
        if(args.Length>0 && args[0]=="panel-follow") {
          ModeTest.Run(true,true);
          return 0;
        }
        bool desktop=true;
        var initial=Local.Load();
        initial.configPath=Local.CodexConfig;
        Local.Atomic(Local.Config,Local.Serialize(initial));
        Local.Atomic(Local.CodexConfig,Entry.SetRoute("",initial,false));
        using(var control=new Control()) {
          var handle=control.Handle;
          using(host=new Host(control,()=>desktop)) {
            Check(host.Current.desktop && host.Current.listening,"desktop launch opens the listener");
            var timer=Stopwatch.StartNew();
            var first=Array.ConvertAll(new int[8],unused=>Probe());
            Wait(()=>Array.TrueForAll(first,t=>t.IsCompleted));
            Check(Array.TrueForAll(first,t=>t.Result.Contains("404 Not Found")),
              "eight simultaneous cold requests reach one worker ("+timer.ElapsedMilliseconds+" ms)");
            int pid=host.Current.pid;
            Wait(()=>host.Current.quota!=null && host.Current.quota.reason=="reserve");
            CheckTrayMenu();
            Check(host.Config.fiveHourReserve==5 && host.Config.weekReserve==2 && host.Current.quota.triggered[0]==300 &&
              host.Current.quota.triggered[1]==10080,
              "previous settings pick up default reserves in the live worker");
            host.Config.fiveHourReserve=0;
            Local.Atomic(Local.Config,Local.Serialize(host.Config));host.Reload();
            Wait(()=>host.Current.quota.triggered!=null && host.Current.quota.triggered.Length==1);
            Check(host.Current.quota.triggered[0]==10080,"2% weekly reserve still protects after 5-hour reserve is off");
            host.Config.weekReserve=0;
            Local.Atomic(Local.Config,Local.Serialize(host.Config));host.Reload();
            Wait(()=>host.Current.quota.reason==null);
            Check(host.Current.pid==pid,"reserve can be disabled without restarting");
            var p=Process.GetProcessById(pid);
            if(p.MainModule.FileName!=host.Config.node)throw new Exception("Not the test worker");
            p.Kill();
            Wait(()=>host.Current.CanSelect() && host.Current.pid!=pid);
            var second=Probe();Wait(()=>second.IsCompleted);
            Check(second.Result.Contains("404 Not Found"),"automatic recovery on same port");
            Local.SelectMode("official");
            Wait(()=>host.Current.CanSelect() && host.Current.mode=="official");
            Check(host.Current.revision>0,"worker acknowledges the current configuration");
            Local.SelectMode("auto");
            Wait(()=>host.Current.mode=="auto");
            var cfg=host.Config;
            cfg.configPath=Local.CodexConfig;
            Local.Atomic(Local.Config,Local.Serialize(cfg));
            string fixture="model_provider = 'openai'\r\n# user setting\r\n";
            Local.Atomic(Local.CodexConfig,Entry.SetRoute(fixture,cfg,false));
            host.Refresh();
            Wait(()=>host.Current.ready && host.Current.login=="chatgpt");
            Delay(120);
            var slow=SlowRequest();
            Wait(()=>File.Exists(Path.Combine(Local.Root,"in-flight")));
            host.Suspend();
            Check(host.Detached && Entry.Read(Local.CodexConfig)==fixture,"quit immediately restores direct configuration");
            Check(!host.Drained,"an active request remains in flight during exit");
            Check(!Listening(),"gateway socket closes before the worker exits");
            var extra=CanConnect();
            Wait(()=>slow.IsCompleted);
            Check(slow.Result=="{\"output\":[\"chatgpt.com\"]}","a response in progress finishes after quit");
            Wait(()=>host.Drained,2000);
            Wait(()=>extra.IsCompleted && !Listening());
            Check(!extra.Result,"exit refuses new connections while draining");
            Check(desktop && !File.Exists(Path.Combine(Local.Root,"resume-on-start")),"quit completes while Codex stays open, without automatic reattachment");
          }
          string api=Path.Combine(Local.Root,"api");
          foreach(bool resident in new[]{false,true}) {
            var saved=Local.Load();
            saved.alwaysOn=resident;
            Local.Atomic(Local.Config,Local.Serialize(saved));
            const string custom="model_provider = 'openai'\n# user edit\n";
            Local.Atomic(Local.CodexConfig,Entry.SetRoute(custom,saved,false));
            using(host=new Host(control,()=>true)) {
              host.EndSession();
              host.EndSession();
              Check(Entry.Read(Local.CodexConfig)==custom && Follow.Pending(Local.Root) &&
                Follow.Due(true)==resident,"confirmed session end restores direct with correct login intent, resident="+resident);
            }
            Follow.Disable(Local.Root);
          }
          Local.Atomic(Local.Config,Local.Serialize(initial));
          using(host=new Host(control,()=>desktop,connect:true)) {
            Check(!Entry.Owned(initial),"no change to config before worker readiness");
            Local.Atomic(Local.CodexConfig,"# concurrent edit\n");
            Wait(()=>host.Drained);
            Check(!Listening() && Entry.Read(Local.CodexConfig)=="# concurrent edit\n","concurrent edit aborts connect cleanly");
          }
          // Simulate Windows login without relying on any real desktop. The
          // worker's ready callback runs only after the test pumps messages.
          var residentCfg=Local.Load();
          residentCfg.alwaysOn=true;
          Local.Atomic(Local.Config,Local.Serialize(residentCfg));
          foreach(var change in new[]{"preferences","provider","login","cancel"}) {
            const string original="model_provider = 'openai'\n";
            string edited=(change=="provider"?"model_provider = 'north'\n":original)+"# saved by Codex\n";
            Local.Atomic(Local.CodexConfig,original);
            Follow.OnNextLogin(true);
            using(host=new Host(control,()=>desktop,connect:true,resuming:true)) {
              Local.Atomic(Local.CodexConfig,edited);
              if(change=="login")File.WriteAllText(api,"");
              if(change=="cancel")Follow.Disable(Local.Root);
              if(change=="preferences") {
                Wait(()=>host.Current.CanSelect());
                Check(Entry.Read(Local.CodexConfig)==Entry.SetRoute(edited,residentCfg,false) && !Follow.Pending(Local.Root),
                  "automatic connection retries a concurrent save and keeps the new settings");
                host.Suspend();
              } else Wait(()=>host.Drained);
              Check(!Listening() && Entry.Read(Local.CodexConfig)==edited && !Follow.Pending(Local.Root),
                "automatic connection respects concurrent "+change+" change and restores the latest file");
            }
            File.Delete(api);
          }
          Local.Atomic(Local.Config,Local.Serialize(initial));
          Local.Atomic(Local.CodexConfig,"model_provider = 'openai'\n");
          using(host=new Host(control,()=>desktop,connect:true)) {
            Wait(()=>host.Current.ready && host.Current.login=="chatgpt");
            Check(!host.Detached && Entry.Owned(host.Config),"explicit connection after validated login");
            File.WriteAllText(api,"");
            host.Refresh();
            Wait(()=>host.Drained);
            Check(!Listening() && !Entry.Owned(host.Config) && host.Current.quota==null,"API login detaches and clears subscription data");
            bool refused=false;
            try {Local.SelectMode("official");}catch(IOException){refused=true;}
            Check(refused && Local.Load().mode=="auto","mode selection cannot enable a subscription in API mode");
          }
          bool blocked=false;
          try {using(new Host(control,()=>desktop,connect:true)){} }catch(IOException){blocked=true;}
          Check(blocked && !Entry.Owned(initial) && !Listening(),"unverified login cannot start a gateway or re-enable subscription");
          File.Delete(api);
          using(host=new Host(control,()=>desktop,connect:true)) {
            Wait(()=>host.Current.login=="chatgpt");
            Check(Entry.Owned(host.Config),"manual reconnect after ChatGPT sign-in");
            var worker=host.Current.pid;
            var valid=Entry.Read(Local.CodexConfig);
            Local.Atomic(Local.CodexConfig,valid+"[unterminated");
            var invalid=SlowRequest();
            Wait(()=>invalid.IsCompleted && host.Current.unavailable);
            Delay(550);
            Check(invalid.IsFaulted && !host.Retiring && !host.Current.CanSelect() && Entry.Read(Local.CodexConfig)==valid+"[unterminated",
              "invalid TOML suspends dispatch without removing the endpoint");
            Local.Atomic(Local.CodexConfig,valid);
            var recovered=SlowRequest();
            Wait(()=>recovered.IsCompleted && host.Current.CanSelect());
            Check(worker==host.Current.pid && recovered.Result.Contains("chatgpt.com"),"valid configuration restores the same worker automatically");
            Local.Atomic(Local.CodexConfig,"");
            var missing=SlowRequest();
            Wait(()=>missing.IsCompleted && host.Current.unavailable);
            Delay(1100);
            Check(!host.Retiring && host.Current.unavailable,"a slow save cannot cancel follow or dispatch a request");
            Local.Atomic(Local.CodexConfig,valid);
            Wait(()=>host.Current.CanSelect());
            Check(missing.IsFaulted && host.Current.pid==worker && Entry.Owned(host.Config),"briefly empty config does not retire or forward");
            Local.Atomic(Local.CodexConfig,Entry.Read(Local.CodexConfig).Replace("'openai'","'north'"));
            var stale=SlowRequest();
            Wait(()=>stale.IsCompleted);
            Check(stale.IsFaulted && stale.Exception.GetBaseException() is WebException,"provider change blocks a loaded thread before tray refresh");
            Wait(()=>host.Drained);
            Check(!Listening() && !Entry.Owned(host.Config) && Entry.Read(Local.CodexConfig).Contains("'north'"),"external provider preserved after detachment");
          }
          var settings=Local.Load();
          var node=settings.node;
          settings.node=Path.Combine(Local.Root,"missing-runtime.exe");
          Local.Atomic(Local.Config,Local.Serialize(settings));
          Local.Atomic(Local.CodexConfig,Entry.SetRoute("# keep\n",settings,false));
          using(host=new Host(control,()=>true)) {
            Wait(()=>host.Drained,16000);
            Check(!Listening() && Entry.Read(Local.CodexConfig)=="# keep\n","repeated worker startup failures restore direct access");
          }
          settings.node=node;
          settings.fiveHourReserve=5;
          var site=new Site{id="north",baseUrl="https://north.example.com/v1"};
          site.Protect("test-only");
          settings.providers.Add(site);
          var currentExe=settings.executable;
          settings.providers.Add(new Site{id="linked",baseUrl="https://linked.example.com/v1",inline=true,imported=true,envKey=""});
          settings.providers.Add(new Site{id="missing",baseUrl="https://missing.example.com/v1",envKey="FIXTURE_MISSING_API_KEY"});
          Local.Atomic(Local.Config,Local.Serialize(settings));
          var native="model_provider = 'north'\n[model_providers.linked]\nbase_url = 'https://linked.example.com/v1'\nexperimental_bearer_token = 'test-only'\n";
          Local.Atomic(Local.CodexConfig,native);
          var log=Path.Combine(Local.Root,"login-count");
          var before=File.ReadAllText(log);
          blocked=false;
          settings.executable=Path.Combine(Local.Root,"prior-app-version.exe");
          Local.Atomic(Local.Config,Local.Serialize(settings));
          try {using(new Host(control,()=>desktop,connect:true,lookup:()=>{throw new Exception("unnecessary CLI lookup");})){} }catch(IOException){blocked=true;}
          Check(blocked && !Listening() && before==File.ReadAllText(log),"external default refused before login checks");
          ModeTest.Direct();
          Check(!File.Exists(Local.Status) && !Listening() && before==File.ReadAllText(log) && Entry.Read(Local.CodexConfig)==native,
            "standalone dashboard has no listener or login poll, and preserves the native config");
          settings.providers.RemoveRange(1,2);
          Local.Atomic(Local.Config,Local.Serialize(settings));
          Local.Atomic(Local.CodexConfig,Entry.SetRoute("model_provider = 'openai'\n",settings,false));
          int lookups=0;
          using(var active=new Mutex(true,Local.Scope))
          using(host=new Host(control,()=>true,lookup:()=>{
            Interlocked.Increment(ref lookups);
            Thread.Sleep(350);
            return currentExe;
          })) {
            Wait(()=>host.Current.CanSelect() && host.Current.quota.reason=="reserve");
            ModeTest.Run();
            Check(lookups==1 && host.Config.executable==currentExe,"resolve the updated desktop path once across all selections");
            Local.Change(c=>{c.officialModels=new[]{"gpt-6"};c.mode="north";});
            Wait(()=>host.Current.mode=="north");
            host.Suspend(StopReason.UserExit);
            Wait(()=>host.Drained,12000);
            Check(!Listening() && !Entry.Owned(host.Config) && Local.Load().mode=="north",
              "exit with custom models restores direct access without changing the pinned preference");
          }
        }
        return 0;
      }catch(Exception e){Console.WriteLine(e);return 1;}
    }
  }
}
