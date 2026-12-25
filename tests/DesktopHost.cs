using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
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
        if(t.ElapsedMilliseconds>max)throw new Exception("Timeout, "+host.Current.phase);
        host.Tick(false);Application.DoEvents();Thread.Sleep(20);
      }
    }
    static void Delay(int ms) {var t=Stopwatch.StartNew();Wait(()=>t.ElapsedMilliseconds>=ms,ms+1000);}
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
        Console.WriteLine(Local.Serialize(new {id=2,result=new {account=new {type="chatgpt"}}}));
        Console.ReadLine();
        Console.WriteLine(Local.Serialize(new {id=3,result=new {accountId="test-account",ordinaryUsageAllowed=true,
          rateLimits=new {limitId="codex",primary=new {usedPercent=95,windowDurationMins=300,resetsAt=Local.Now+60},
            secondary=new {usedPercent=98,windowDurationMins=10080,resetsAt=Local.Now+600}}}}));
        return 0;
      }
      try {
        bool desktop=false;
        using(var control=new Control()) {
          var handle=control.Handle;
          using(host=new Host(control,()=>desktop,1,0.05)) {
            Check(host.Current.pid==0 && host.Current.phase=="sleep","launch without a worker");
            var timer=Stopwatch.StartNew();
            var first=Probe();Wait(()=>first.IsCompleted);
            Check(first.Result.Contains("404 Not Found"),"cold start forwards the first request ("+timer.ElapsedMilliseconds+" ms)");
            int pid=host.Current.pid;
            Wait(()=>host.Current.quota!=null && host.Current.quota.reason=="reserve");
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
            using(var held=new TcpClient("127.0.0.1",host.Config.port)){
              Delay(1450);
              Check(host.Current.pid==pid && host.Current.ready,"held connection delays worker exit");
            }
            Wait(()=>host.Current.pid==0);
            Check(host.Current.phase=="sleep","worker exits after idle grace");
            desktop=true;
            Wait(()=>host.Current.ready);
            pid=host.Current.pid;
            Check(pid!=0,"desktop prewarms worker");
            desktop=false;Delay(275);desktop=true;Delay(1200);
            Check(pid==host.Current.pid,"desktop restart during grace reuses worker");
            var p=Process.GetProcessById(pid);
            if(p.MainModule.FileName!=host.Config.node)throw new Exception("Not the test worker");
            p.Kill();
            Wait(()=>host.Current.ready && host.Current.pid!=pid);
            var second=Probe();Wait(()=>second.IsCompleted);
            Check(second.Result.Contains("404 Not Found"),"automatic recovery on same port");
            desktop=false;
            host.Config.alwaysOn=true;
            Delay(1400);
            Check(host.Current.ready,"always-on mode");
            host.Config.alwaysOn=false;
            Wait(()=>host.Current.pid==0);
            Check(host.Current.phase=="sleep","follow mode restored");
            Local.Atomic(Local.CodexConfig,Entry.SetRoute("",host.Config,false));
            Local.SelectMode("official");
            Wait(()=>host.Current.CanSelect() && host.Current.mode=="official");
            Check(host.Current.ready,"a mode selection wakes a previously verified idle worker");
            Local.SelectMode("auto");
            Wait(()=>host.Current.mode=="auto");
            var cfg=host.Config;
            cfg.configPath=Local.CodexConfig;
            Local.Atomic(Local.Config,Local.Serialize(cfg));
            string fixture="model_provider = 'openai'\r\n# user setting\r\n";
            Local.Atomic(Local.CodexConfig,Entry.SetRoute(fixture,cfg,false));
            desktop=true;
            host.Refresh();
            Wait(()=>host.Current.ready && host.Current.login=="chatgpt");
            Delay(120);
            host.Suspend(true,true);
            Check(host.Detached && !host.Drained && Entry.Read(Local.CodexConfig)==fixture,"manual exit restores direct config while keeping old port alive");
            var cached=Probe();Wait(()=>cached.IsCompleted);
            Check(cached.Result.Contains("404 Not Found"),"cached endpoint remains reachable until Codex exits");
            desktop=false;
            Wait(()=>host.Drained);
            Check(File.Exists(Path.Combine(Local.Root,"resume-on-start")),"manual exit remembers opt-in");
          }
          desktop=true;
          using(host=new Host(control,()=>desktop,1,0.05)) {
            Wait(()=>host.Current.ready && host.Current.login=="chatgpt");
            Check(!host.Detached && Entry.Owned(host.Config),"next launch reattaches after validated login");
            string api=Path.Combine(Local.Root,"api");
            File.WriteAllText(api,"");
            host.Refresh();
            Wait(()=>host.Detached && host.Current.login=="api");
            Check(!Entry.Owned(host.Config) && host.Current.quota.updated==0,"API login detaches and clears subscription data");
            bool refused=false;
            try {Local.SelectMode("official");}catch(IOException){refused=true;}
            Check(refused && Local.Load().mode=="auto","mode selection cannot enable a subscription in API mode");
            refused=false;
            try {host.Resume();}catch(IOException){refused=true;}
            Check(refused && !Entry.Owned(host.Config),"unverified login cannot re-enable subscription");
            File.Delete(api);
            host.Refresh();
            Wait(()=>host.Current.login=="chatgpt");
            host.Resume();
            Check(Entry.Owned(host.Config),"manual reconnect after ChatGPT sign-in");
            Local.Atomic(Local.CodexConfig,Entry.Read(Local.CodexConfig).Replace("'openai'","'north'"));
            host.Reload();
            Wait(()=>host.Detached);
            Check(!Entry.Owned(host.Config) && Entry.Read(Local.CodexConfig).Contains("'north'"),"external provider preserved after detachment");
            host.Suspend(true,false);
            Check(!File.Exists(Path.Combine(Local.Root,"resume-on-start")),"permanent removal never reattaches");
          }
          var settings=Local.Load();
          settings.fiveHourReserve=5;
          var site=new Site{id="north",baseUrl="https://north.example.com/v1"};
          site.Protect("test-only");
          settings.providers.Add(site);
          var currentExe=settings.executable;
          settings.executable=Path.Combine(Local.Root,"prior-app-version.exe");
          Local.Atomic(Local.Config,Local.Serialize(settings));
          Local.Atomic(Local.CodexConfig,Entry.SetRoute("model_provider = 'openai'\n",settings,false));
          int lookups=0;
          using(host=new Host(control,()=>true,lookup:()=>{
            Interlocked.Increment(ref lookups);
            Thread.Sleep(350);
            return currentExe;
          })) {
            Wait(()=>host.Current.CanSelect() && host.Current.quota.reason=="reserve");
            ModeTest.Run();
            Check(lookups==1 && host.Config.executable==currentExe,"resolve the updated desktop path once across all selections");
          }
        }
        return 0;
      }catch(Exception e){Console.WriteLine(e);return 1;}
    }
  }
}
