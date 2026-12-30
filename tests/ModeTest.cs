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
    static void CheckQuotaAlerts() {
      var cfg=Local.Parse<Settings>("{\"mode\":\"auto\"}");
      cfg.providers=new List<Site>{new Site{id="private-site"}};
      if(!cfg.quotaAlerts)throw new Exception("Old settings did not enable quota alerts");
      var alerts=new QuotaAlerts();
      const long now=2500;
      var five=new Period{used=95,mins=300,reset=now+300};
      var week=new Period{used=98,mins=10080,reset=now+900};
      var q=new Quota{reason="reserve",triggered=new[]{300,10080},updated=now,until=now+180,windows=new[]{five,week}};
      var state=new State{mode="auto",ready=true,login="chatgpt",quota=q,usable=new[]{"private-site"}};
      Action<string> check=expected=>{
        string actual=alerts.Update(state,cfg,now);
        if(expected==null?actual!=null:actual==null || !actual.Contains(expected) || actual.Contains("private-site"))
          throw new Exception("Unexpected quota notification: "+actual);
      };
      cfg.quotaAlerts=false;check(null);cfg.quotaAlerts=true;
      state.login="api";check(null);state.login="chatgpt";
      state.unavailable=true;check(null);state.unavailable=false;
      state.ready=false;check(null);state.ready=true;
      q.until=now;check(null);q.until=now+180;
      q.updated=now-180;check(null);q.updated=now;
      check("5 小时额度剩余 5%，每周额度剩余 2%");check(null);
      five.used=96;week.used=99;check(null);
      cfg.mode=state.mode="official";check(null);
      q.reason=null;q.updated=0;q.windows=null;check(null);
      q.reason="reserve";q.updated=now;q.windows=new[]{five,week};check(null);
      five.used=10;q.triggered=new[]{10080};check(null);
      five.used=95;check(null);
      q.triggered=new[]{300,10080};check("仅使用官方");check(null);
      cfg.mode=state.mode="auto";cfg.providers[0].excludeFromAuto=true;cfg.strictReserve=true;
      week.used=2;check(null);
      week.used=98;check("暂停推理");check(null);
      cfg.fiveHourReserve=cfg.weekReserve=0;check(null);
      q.reason="exhausted";q.updated=0;q.windows=null;check("官方订阅额度已用尽");check(null);
      q.reason=null;check(null);q.reason="exhausted";check(null);
      q.reason=null;q.windows=new[]{five,week};q.updated=now;check(null);
      q.reason="exhausted";check("官方订阅额度已用尽");check(null);
      q.scoped=true;check("当前模型的官方额度已用尽");check(null);
      cfg.fiveHourReserve=10;cfg.mode=state.mode="private-site";
      q.reason="reserve";q.scoped=false;q.triggered=new[]{300};
      five.used=90;check("5 小时额度剩余 10%");check(null);
      q.updated=now+300;q.until=now+480;five.reset=now+600;
      if(alerts.Update(state,cfg,now+300)==null || alerts.Update(state,cfg,now+301)!=null)
        throw new Exception("Missing or repeated warning after a window reset");
      Console.WriteLine("OK  quota alerts, opt-out, independent windows, stale data, recovery and scoped exhaustion");
    }
    static T Field<T>(Dashboard panel,string name) {
      return (T)typeof(Dashboard).GetField(name,BindingFlags.Instance|BindingFlags.NonPublic).GetValue(panel);
    }
    static void CheckAutoStatus() {
      var cfg=new Settings{mode="auto",providers=new List<Site>{
        new Site{id="manual",baseUrl="https://a.example.org",excludeFromAuto=true},
        new Site{id="north",baseUrl="https://n.example.org"},
        new Site{id="south",baseUrl="https://s.example.org"}}};
      var until=Local.Now+120;
      var snapshot=new State{ready=true,mode="auto",login="chatgpt",usable=new[]{"manual","north","south"},
        quota=new Quota{reason="reserve",until=until},paused=new[]{new Pause{id="north",until=until}}};
      var panel=new Dashboard(false);
      Action<string> check=expected=>{
        panel.Render(cfg,snapshot);
        var status=Field<TextBlock>(panel,"status").Text;
        if(!status.Contains(expected))throw new Exception("Unexpected automatic route: "+status);
      };
      try {
        check("优先 south");
        snapshot.usable=new[]{"manual","north"};
        check("重试 north");
        snapshot.usable=new[]{"manual"};
        check("走官方");
        cfg.strictReserve=true;
        check("暂停推理");
        var recent=Field<TextBlock>(panel,"recent");
        snapshot.last=new Activity{at=Local.Now,site="manual",kind="ws",route="model"};
        panel.Render(cfg,snapshot);
        if(!recent.Text.Contains("manual") || !recent.Text.Contains("WebSocket") || !recent.Text.Contains("对话指定") ||
           !recent.ToolTip.ToString().Contains("子任务"))throw new Exception("Missing WebSocket route or scope");
        snapshot.last=new Activity{at=Local.Now,site="local",kind="model"};
        panel.Render(cfg,snapshot);
        if(!recent.Text.Contains("指定模型不可用") || recent.Text.Contains("对话指定"))
          throw new Exception("Unlabelled failure inherited a route");
        Console.WriteLine("OK  panel matches auto routes with excluded, cooling and missing sites");
      } finally {panel.Close();}
    }
    internal static async Task Wait(Func<bool> condition,int timeout=3000) {
      var time=Stopwatch.StartNew();
      while(!condition()) {
        if(time.ElapsedMilliseconds>timeout)throw new Exception("Missing panel update");
        await Task.Delay(1);
      }
    }
    static void Click(Button button) {
      button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
      if(!button.Background.Equals(Ui.B(Ui.Teal)))throw new Exception("No synchronous selection feedback");
    }
    static async Task VerifyRoute(string mode,string expected=null) {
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
        if(reply!="{\"output\":[\""+(expected??(mode=="official"?"chatgpt.com":"north.example.com"))+"\"]}")
          throw new Exception("Incorrect route for "+mode);
      }
    }
    static async Task CheckModelRoute(Dashboard panel) {
      var before=Local.Read<State>(Local.Status);
      Local.Change(c=>{
        c.officialModels=new[]{"gpt-6"};
        c.providers[0].models=new[]{"org/new:free"};
        c.providers[0].excludeFromAuto=true;
      });
      await Wait(()=>Local.Read<State>(Local.Status).revision>before.revision);
      var cfg=Local.Load();
      using(var client=new WebClient{Proxy=null,Encoding=System.Text.Encoding.UTF8}) {
        client.Headers.Add("Authorization","Bearer test-chat");
        client.Headers.Add("ChatGPT-Account-Id","test-account");
        client.Headers.Add("Originator","Codex Desktop");
        string json=await client.DownloadStringTaskAsync(new Uri(Entry.Endpoint(cfg)+"/models"));
        var list=Local.Parse<Dictionary<string,Dictionary<string,object>[]>>(json)["models"];
        if(list.Length!=3 || (string)list[1]["display_name"]!="官方 · gpt-6" ||
           (string)list[2]["display_name"]!="north · org/new:free")
          throw new Exception("Missing worker models");
        Func<int,Task<string>> select=i=>client.UploadStringTaskAsync(new Uri(Entry.Endpoint(cfg)+"/responses"),
          Local.Serialize(new {model=list[i]["slug"],input="test"}));
        var recent=Field<TextBlock>(panel,"recent");
        var reply=await select(2);
        if(!reply.Contains("north.example.com"))throw new Exception("Failed site selection");
        await Wait(()=>recent.Text.Contains("north") && recent.Text.Contains("对话指定"));
        await VerifyRoute("official");
        await Wait(()=>recent.Text.Contains("仅官方"));
        Local.SelectMode("auto");
        await Wait(()=>Field<TextBlock>(panel,"status").Text.Contains("无站点可切换"));
        await VerifyRoute("auto","chatgpt.com");
        await Wait(()=>recent.Text.Contains("自动选择"));
        reply=await select(2);
        if(!reply.Contains("north.example.com"))throw new Exception("Auto exclusion hid the selected model");
        Local.SelectMode("north");
        await Wait(()=>Local.Read<State>(Local.Status).mode=="north");
        reply=await select(1);
        if(!reply.Contains("chatgpt.com"))throw new Exception("Failed subscription selection");
        await Wait(()=>recent.Text.Contains("官方") && recent.Text.Contains("对话指定"));
        await VerifyRoute("north");
        await Wait(()=>recent.Text.Contains("固定站点"));
      }
      Local.Change(c=>{
        c.officialModels=new string[0];
        c.providers[0].models=new string[0];
        c.providers[0].excludeFromAuto=false;
      });
      await Wait(()=>!Field<Settings>(panel,"cfg").providers[0].excludeFromAuto);
      Console.WriteLine("OK  live worker skips manual-only sites in auto and allows pinned and explicit model routes");
    }
    static async Task CheckPanelQuota(Dashboard panel) {
      var refresh=Field<Button>(panel,"refresh");
      var label=Field<TextBlock>(panel,"refreshLabel");
      var updated=Field<TextBlock>(panel,"updated");
      var gauges=Field<Grid>(panel,"gauges");
      var spin=Field<System.Windows.Media.RotateTransform>(panel,"spin");
      Func<State> current=()=>Field<State>(panel,"state");
      Action click=()=>refresh.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
      var before=current();
      var prior=gauges.Children[0];
      var hold=Path.Combine(Local.Root,"hold-quota");
      var soon=Path.Combine(Local.Root,"short-quota");
      File.WriteAllText(hold,"1");
      try {
        click();click();
        if(refresh.IsEnabled || label.Text!="刷新中")throw new Exception("No immediate quota feedback");
        await Wait(()=>current().quotaCheck!=null && File.Exists(Path.Combine(Local.Root,"reading-quota")));
        panel.Render(Local.Load(),current());
        if(refresh.IsEnabled || current().revision!=before.revision+1 || current().quotaCheck.finished!=0 ||
           prior!=gauges.Children[0])throw new Exception("Login or status update interrupted quota feedback");
        panel.Close();
        if(spin.HasAnimatedProperties)throw new Exception("Hidden panel kept the quota animation alive");
        Local.Signal(".activate");
        await Wait(()=>panel.IsVisible);
        if(refresh.IsEnabled)throw new Exception("Reopening lost the pending quota request");
      } finally {File.Delete(hold);}
      await Wait(()=>refresh.IsEnabled && label.Text=="重试");
      if(!updated.Text.Contains("刷新失败") || current().quota.updated!=before.quota.updated ||
         current().quotaCheck.ok || prior!=gauges.Children[0])throw new Exception("Failed read changed the last good quota");
      File.WriteAllText(soon,"1");
      try {
        click();
        await Wait(()=>refresh.IsEnabled && updated.Text.Contains("已更新"));
        if(current().quotaCheck.id!=2 || !current().quotaCheck.ok || spin.HasAnimatedProperties)
          throw new Exception("Quota retry did not finish cleanly");
        // No inference is sent in this fixture. Let a reset force the same
        // auto check as a long idle period without sleeping for 30 seconds.
        int revision=current().revision;
        long reset=current().quota.windows.First(w=>w.mins==300).reset;
        panel.Close();
        await Wait(()=>Local.Now>=reset);
        Local.Signal(".activate");
        await Wait(()=>panel.IsVisible && current().quotaCheck.id==3 && current().quotaCheck.ok);
        reset=current().quota.windows.First(w=>w.mins==300).reset;
        File.Delete(soon);
        await Wait(()=>Local.Now>=reset);
        typeof(Window).GetMethod("OnActivated",BindingFlags.NonPublic|BindingFlags.Instance).Invoke(panel,new object[]{EventArgs.Empty});
        await Wait(()=>current().quotaCheck.id==4 && current().quotaCheck.ok);
        if(current().revision!=revision || current().pid!=before.pid)
          throw new Exception("A panel visit reconfigured or replaced the worker");
      } finally {File.Delete(soon);}
      Console.WriteLine("OK  quota progress, coalescing, hide, failure, retry, tray reopen and focus without reloading keys");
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
      if(panel.Left<0 || panel.Top<0 || panel.Topmost || !panel.IsVisible)
        throw new Exception("First tray activation failed to bring the off-screen window back");
      Console.WriteLine("OK  first tray activation presents preloaded window on the desktop");
      await CheckPanelQuota(panel);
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
      await CheckModelRoute(panel);
      await Wait(()=>status.Text.Contains("已固定 north"));
      await VerifyRoute("north");
      var pin=buttons[2];
      var menu=Field<Popup>(panel,"picker");
      var choices=Field<StackPanel>(panel,"choices");
      var label=pin.Content;
      var settingsStamp=File.GetLastWriteTimeUtc(Local.Config);
      for(int i=0;i<6;i++) {
        Click(pin);
        if(menu.IsOpen!=(i%2==0))throw new Exception("Fixed picker failed to toggle");
        Local.Signal(".published");
        await Task.Delay(20);
        if(menu.IsOpen!=(i%2==0) || pin.Content!=label)throw new Exception("Refresh disturbed the station picker");
      }
      Click(pin);
      ((Button)choices.Children[0]).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
      if(menu.IsOpen || pin.Content!=label || Field<bool>(panel,"saving") ||
          File.GetLastWriteTimeUtc(Local.Config)!=settingsStamp)throw new Exception("Re-selecting the pinned site changed settings");
      Click(buttons[1]);
      await Wait(()=>status.Text.Contains("仅使用官方"));
      pin.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
      ((Button)choices.Children[0]).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
      await Wait(()=>!menu.IsOpen && status.Text.Contains("已固定 north"));
      await VerifyRoute("north");
      Click(pin);
      panel.Close();
      if(panel.IsVisible || menu.IsOpen || Field<DispatcherTimer>(panel,"timer").IsEnabled)
        throw new Exception("Hidden panel still active");
      Local.Signal(".activate");
      await Wait(()=>panel.IsVisible && status.Text.Contains("已固定 north"));
      panel.WindowState=WindowState.Minimized;
      Local.Signal(".activate");
      await Wait(()=>panel.IsVisible && panel.WindowState==WindowState.Normal);
      if(panel.Topmost || !Field<DispatcherTimer>(panel,"timer").IsEnabled ||
        Field<DispatcherTimer>(panel,"idle").IsEnabled)throw new Exception("Incorrect panel state after tray activation");
      Console.WriteLine("OK  tray signal restores minimized panel, stops expiry and resumes live updates");
      Console.WriteLine("OK  fixed site toggle, refresh, same-site no-op, route, hide and tray reopen");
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
      var enable=Field<Button>(panel,"enable");
      var note=Field<TextBlock>(panel,"directNote");
      var follow=Field<Button>(panel,"follow");
      if(!quit.IsVisible || !enable.IsVisible || follow.IsVisible || !note.Text.Contains("单独计费") ||
         Field<UniformGrid>(panel,"routes").IsVisible || Follow.Pending(Local.Root))
        throw new Exception("Wrong direct-mode controls");
      var sites=Field<Settings>(panel,"cfg").providers;
      var badge=typeof(Dashboard).GetMethod("Badge",BindingFlags.Instance|BindingFlags.NonPublic);
      Func<Site,string> read=p=>(string)badge.Invoke(panel,new object[]{p,true});
      if(read(sites[0])!="本机加密" || read(sites[1])!="配置文件" || read(sites[2])!="缺少密钥")
        throw new Exception("Direct mode incorrectly reports stored, linked or missing credentials");
      var changed=new Site{id="linked",baseUrl="https://changed.example.com/v1",inline=true,imported=true};
      if(read(changed)!="关联已变")throw new Exception("Stale site misreported as a missing key");
      await UpdateTest.Run();
      Local.Change(c=>c.weekReserve=3,true);
      if(Local.Load().weekReserve!=3)throw new Exception("Failed to save detached preference");
      Follow.OnNextLogin(false);
      Local.Signal(".published");
      await Wait(()=>follow.IsVisible && !enable.IsVisible && note.Text.Contains("自动接入"));
      follow.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
      await Wait(()=>!follow.IsVisible && enable.IsVisible && !Follow.Pending(Local.Root));
      Console.WriteLine("OK  native panel distinguishes first opt-in from waiting and allows cancelling follow");
      quit.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
      if(panel.IsVisible)throw new Exception("Standalone exit button did not close the panel");
      Console.WriteLine("OK  direct panel, independent credential badges, provider, offline save and visible quit");
    }
    public static void Direct(){Run(true);}
    static async Task ExerciseFollow(Dashboard panel) {
      var provider=Field<TextBlock>(panel,"provider");
      var enable=Field<Button>(panel,"enable");
      var note=Field<TextBlock>(panel,"directNote");
      var follow=Field<Button>(panel,"follow");
      var routes=Field<UniformGrid>(panel,"routes");
      var native=Entry.Read(Local.CodexConfig);
      await Wait(()=>provider.Text.Contains("north") && enable.IsEnabled && enable.IsVisible);
      enable.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
      await Wait(()=>Follow.Pending(Local.Root) && follow.IsVisible && !enable.IsVisible && note.Text.Contains("自动接入"));
      if(Entry.Read(Local.CodexConfig)!=native)throw new Exception("Enabling follow took over native route");
      string original="# default provider, keep user settings\n";
      for(int i=0;i<2;i++) {
        Local.Atomic(Local.CodexConfig,original);
        await Wait(()=>routes.IsVisible && routes.IsEnabled && !Follow.Pending(Local.Root),8000);
        if(!panel.IsVisible || Entry.Read(Local.CodexConfig)!=Entry.SetRoute(original,Local.Load(),false))
          throw new Exception("Open panel failed to track the new gateway");
        Local.Atomic(Local.CodexConfig,Entry.SetRoute(native,Local.Load(),false));
        await Wait(()=>!routes.IsVisible && follow.IsVisible && note.Text.Contains("自动接入") &&
          !Local.Running() && Entry.Read(Local.CodexConfig)==native,8000);
      }
      panel.Close();
      if(panel.IsVisible || !Follow.Pending(Local.Root))throw new Exception("Close unexpectedly disabled follow");
      Console.WriteLine("OK  a single panel follows two live provider round trips with no extra click or prompt");
    }
    public static void Run(bool direct=false,bool follow=false) {
      if(!direct){CheckQuotaAlerts();CheckAutoStatus();}
      var panel=new Dashboard(true,true){ShowInTaskbar=false,ShowActivated=false,Opacity=0,
        WindowStartupLocation=WindowStartupLocation.Manual,Left=-10000,Top=-10000};
      var frame=new DispatcherFrame();
      Exception error=null;
      bool tested=false;
      panel.ContentRendered+=async (s,e)=>{
        if(tested)return;
        tested=true;
        try {
          if(follow)await ExerciseFollow(panel);
          else if(direct)await ExerciseDirect(panel);
          else await Exercise(panel);
        }catch(Exception ex){error=ex;}
        if(!direct) {
          Local.Signal(".closePanel");
          try {await Wait(()=>!panel.IsLoaded);}catch(Exception ex){if(error==null)error=ex;}
        }
        if(panel.IsVisible)panel.Close();
        frame.Continue=false;
      };
      if(direct)panel.Show();
      else {
        panel.Prepare();
        if(panel.IsVisible || Field<DispatcherTimer>(panel,"timer").IsEnabled)throw new Exception("Warmup should stay idle");
        if(!Local.Signal(".activate"))throw new Exception("Preloaded panel missed first tray click");
      }
      Dispatcher.PushFrame(frame);
      if(error!=null)throw error;
    }
  }
}
