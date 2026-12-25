using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Threading;

namespace CodexRelay {
  static class ModeTest {
    static T Field<T>(Dashboard panel,string name) {
      return (T)typeof(Dashboard).GetField(name,BindingFlags.Instance|BindingFlags.NonPublic).GetValue(panel);
    }
    static async Task Wait(Func<bool> condition) {
      var time=Stopwatch.StartNew();
      while(!condition()) {
        if(time.ElapsedMilliseconds>3000)throw new Exception("Missing mode acknowledgement");
        await Task.Delay(1);
      }
    }
    static void Click(Button button) {
      button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
      if(!button.Background.Equals(Ui.B(Ui.White)))throw new Exception("No synchronous selection feedback");
    }
    static async Task VerifyRoute(string mode) {
      var cfg=Local.Load();
      if(cfg.mode!=mode || Local.Read<State>(Local.Status).mode!=mode)
        throw new Exception("Mode, saved preference and worker disagree");
      using(var client=new WebClient{Proxy=null}) {
        client.Headers.Add("Authorization","Bearer test-chat");
        client.Headers.Add("ChatGPT-Account-Id","test-account");
        client.Headers.Add("Originator","Codex Desktop");
        client.Headers.Add("Content-Type","application/json");
        var reply=await client.UploadStringTaskAsync(new Uri(Entry.Endpoint(cfg)+"/responses"),
          "{\"model\":\"gpt-6\",\"input\":\"test\"}");
        if(reply!="{\"output\":[\""+(mode=="official"?"chatgpt.com":"north.example.com")+"\"]}")
          throw new Exception("Incorrect route for "+mode);
      }
    }
    static async Task Exercise(Dashboard panel) {
      var routes=Field<UniformGrid>(panel,"routes");
      var status=Field<TextBlock>(panel,"status");
      var buttons=routes.Children.Cast<Button>().ToArray();
      var log=Path.Combine(Local.Root,"login-count");
      var before=File.ReadAllText(log);
      var latency=new List<double>();
      var feedback=new List<double>();
      await Wait(()=>routes.IsEnabled && status.Text.Contains("north"));
      var original=Local.Read<State>(Local.Status);
      var route=Entry.Read(Local.CodexConfig);
      var stamp=File.GetLastWriteTimeUtc(Local.CodexConfig);
      for(int i=0;i<30;i++) {
        bool official=i%2==0;
        var sw=Stopwatch.StartNew();
        Click(buttons[official?1:0]);
        feedback.Add(sw.Elapsed.TotalMilliseconds);
        await Wait(()=>status.Text.Contains(official?"仅使用官方":"优先 north"));
        latency.Add(sw.Elapsed.TotalMilliseconds);
        await VerifyRoute(official?"official":"auto");
      }
      for(int i=0;i<51;i++)Click(buttons[(i+1)%2]);
      await Wait(()=>status.Text.Contains("仅使用官方"));
      await VerifyRoute("official");
      Local.SelectMode("north");
      await Wait(()=>status.Text.Contains("已固定 north"));
      await VerifyRoute("north");
      if(Local.Read<State>(Local.Status).pid!=original.pid || Entry.Read(Local.CodexConfig)!=route ||
         File.GetLastWriteTimeUtc(Local.CodexConfig)!=stamp)
        throw new Exception("Mode selection restarted the gateway or rewrote the Codex configuration");
      if(File.ReadAllText(log)!=before)throw new Exception("Extra CLI login checks");
      if(latency.OrderBy(x=>x).ElementAt(28)>450)throw new Exception("Unexpected delay waiting for mode");
      Console.WriteLine("OK  30 WPF selections, 51 rapid clicks, tray sync and requests. Same worker and entry. No login subprocess.");
      Console.WriteLine("Selection handler median {0:F2} ms, worker + UI median {1:F2} ms, p95 {2:F2} ms, max {3:F2} ms",
        feedback.OrderBy(x=>x).ElementAt(14),latency.OrderBy(x=>x).ElementAt(14),
        latency.OrderBy(x=>x).ElementAt(28),latency.Max());
    }
    static async Task ExerciseDirect(Dashboard panel) {
      var quit=Field<Button>(panel,"quit");
      var provider=Field<TextBlock>(panel,"provider");
      await Wait(()=>provider.Text.Contains("north"));
      if(!quit.IsVisible || Field<Button>(panel,"enable").IsVisible || Field<UniformGrid>(panel,"routes").IsVisible)
        throw new Exception("Wrong direct-mode controls");
      var sites=Field<Settings>(panel,"cfg").providers;
      var badge=typeof(Dashboard).GetMethod("Badge",BindingFlags.Instance|BindingFlags.NonPublic);
      Func<Site,string> read=p=>(string)badge.Invoke(panel,new object[]{p,true});
      if(read(sites[0])!="本机加密" || read(sites[1])!="配置文件" || read(sites[2])!="缺少密钥")
        throw new Exception("Direct mode incorrectly reports stored, linked or missing credentials");
      var changed=new Site{id="linked",baseUrl="https://changed.example.com/v1",inline=true,imported=true};
      if(read(changed)!="关联已变")throw new Exception("Stale site misreported as a missing key");
      Local.Change(c=>c.weekReserve=3,true);
      if(Local.Load().weekReserve!=3)throw new Exception("Failed to save detached preference");
      quit.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
      if(panel.IsVisible)throw new Exception("Standalone exit button did not close the panel");
      Console.WriteLine("OK  direct panel, independent credential badges, provider, offline save and visible quit");
    }
    public static void Direct(){Run(true);}
    public static void Run(bool direct=false) {
      var panel=new Dashboard(true){ShowInTaskbar=false,ShowActivated=false,
        WindowStartupLocation=WindowStartupLocation.Manual,Left=-10000,Top=-10000};
      var frame=new DispatcherFrame();
      Exception error=null;
      panel.ContentRendered+=async (s,e)=>{
        try {if(direct)await ExerciseDirect(panel);else await Exercise(panel);}catch(Exception ex){error=ex;}
        finally {if(panel.IsVisible)panel.Close();frame.Continue=false;}
      };
      panel.Show();
      Dispatcher.PushFrame(frame);
      if(error!=null)throw error;
    }
  }
}
