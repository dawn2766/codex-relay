using System;
using System.Collections.Generic;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;

namespace CodexRelay {
  class PriorityTest {
    static void Check(bool ok,string name) {
      if(!ok)throw new Exception(name);
      Console.WriteLine("OK  "+name);
    }
    // Hit-test the rendered layout without moving the system pointer.
    static Border GripAt(StackPanel list,double x,double y) {
      var hit=VisualTreeHelper.HitTest(list,new Point(x,y));
      for(DependencyObject v=hit==null?null:hit.VisualHit;v!=null && v!=list;v=VisualTreeHelper.GetParent(v)) {
        var grip=v as Border;
        if(grip!=null && grip.Cursor==Cursors.SizeNS)return grip;
      }
      return null;
    }
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr window,uint message,IntPtr wParam,IntPtr lParam);
    static void CheckCaption(bool small) {
      const int HTCLIENT=1,HTCAPTION=2;
      var panel=new Ui("Codex Relay",small?490:660,small){ShowInTaskbar=false,ShowActivated=false,
        WindowStartupLocation=WindowStartupLocation.Manual,Left=-5000,Top=-5000};
      var tools=(StackPanel)panel.Header.Children[1];
      if(!small)tools.Children.Insert(0,Ui.Gap(Ui.Btn("Exit",()=>{}),0,0,10));
      panel.Body.Children.Add(new TextBox{Text="input"});
      panel.Show();
      try {
        panel.UpdateLayout();
        var handle=new WindowInteropHelper(panel).Handle;
        Func<Point,int> hit=point=>{
          int x=(int)Math.Round(point.X),y=(int)Math.Round(point.Y);
          return SendMessage(handle,0x84,IntPtr.Zero,new IntPtr((y<<16)|(x&65535))).ToInt32(); // WM_NCHITTEST
        };
        Func<FrameworkElement,int> center=element=>hit(element.PointToScreen(new Point(element.ActualWidth/2,element.ActualHeight/2)));
        Check(hit(panel.PointToScreen(new Point(panel.ActualWidth/2,6)))==HTCAPTION &&
          center(panel.Header)==HTCAPTION && center(panel.Heading)==HTCAPTION &&
          (small || center((Image)((StackPanel)panel.Header.Children[0]).Children[0])==HTCAPTION),
          (small?"dialog":"dashboard")+" title, icon and blank top strip use native drag");
        Check(tools.Children.Cast<Button>().All(b=>center(b)==HTCLIENT) && center(panel.Body)==HTCLIENT,
          "title buttons and editor stay interactive");
      } finally {panel.Close();}
    }
    static IEnumerable<T> Find<T>(DependencyObject root) where T:DependencyObject {
      foreach(var child in LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()) {
        if(child is T)yield return (T)child;
        else foreach(var item in Find<T>(child))yield return item;
      }
    }
    static void InvokeAndWait(Ui dialog,string label) {
      var button=Find<Button>(dialog).Single(b=>System.Windows.Automation.AutomationProperties.GetName(b)==label);
      dialog.Dispatcher.BeginInvoke(new Action(()=>button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent))));
      var timer=System.Diagnostics.Stopwatch.StartNew();
      do {
        dialog.Dispatcher.Invoke(System.Windows.Threading.DispatcherPriority.Background,new Action(()=>{}));
        System.Threading.Thread.Sleep(10);
      } while(!button.IsEnabled && timer.ElapsedMilliseconds<4000);
      Check(button.IsEnabled,"dialog action completed: "+label);
    }
    static void ExpandTest(Ui dialog) {
      var toggle=Named<Button>(dialog,"展开测试");
      Check(toggle.IsEnabled && !Find<Button>(dialog).Any(b=>System.Windows.Automation.AutomationProperties.GetName(b)=="测试连接"),
        "opening settings does not build or run a connection test");
      toggle.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
    }
    static void CheckProbe(Ui dialog) {
      InvokeAndWait(dialog,"测试连接");
      Check(!Find<WebSocketOption>(dialog).Single().Preferred &&
        Find<TextBlock>(dialog).Any(t=>t.Text.Contains("预热成功") && t.Text.Contains("42 ms")),
        "WebSocket probe uses the selected model without changing the preference");
    }
    static void CheckModels() {
      var site=new Site{id="north",baseUrl="https://north.example.org/v1",models=new[]{"saved"}};
      site.Protect("picker-test");
      var panel=new SiteModels(site,Local.Load()){ShowInTaskbar=false,ShowActivated=false,
        WindowStartupLocation=WindowStartupLocation.Manual,Left=-5000,Top=-5000};
      try {
        panel.Show();
        Check(!Find<CheckBox>(panel).Any(c=>System.Windows.Automation.AutomationProperties.GetName(c).Contains("WebSocket")) &&
          !Find<Button>(panel).Any(b=>System.Windows.Automation.AutomationProperties.GetName(b)=="测试连接"),
          "the model picker has no transport controls");
        Check(!Find<ComboBox>(panel).Any() && !Find<Expander>(panel).Any() &&
          Find<TextBlock>(panel).Any(t=>t.Text.Contains("上下文压缩")),"model dialog links to site-wide settings");
        var list=Find<ListBox>(panel).Single();
        var field=Find<TextBox>(panel).Single();
        Func<string,Button> action=name=>Find<Button>(panel).Single(b=>System.Windows.Automation.AutomationProperties.GetName(b)==name);
        InvokeAndWait(panel,"获取列表");
        Check(list.Items.Count==2 && panel.Result.SequenceEqual(site.models),"read only IDs with the site's protected key and preserve selection");
        field.Text="NEW";
        panel.UpdateLayout();
        var item=(ListBoxItem)list.ItemContainerGenerator.ContainerFromIndex(0);
        var row=(Border)VisualTreeHelper.GetChild(item,0);
        var check=(CheckBox)row.Child;
        Check(list.Items.Count==1 && check.IsChecked==false,"case-insensitive model list search");
        typeof(CheckBox).GetMethod("OnClick",System.Reflection.BindingFlags.Instance|System.Reflection.BindingFlags.NonPublic)
          .Invoke(check,null);
        var add=action("添加");
        field.Text="bad id";
        Check(!add.IsEnabled,"invalid model cannot be added");
        field.Text=" manual/model-v2:free ";
        add.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        field.Text="org/new:free";
        Check(!add.IsEnabled && panel.Result.SequenceEqual(new[]{"manual/model-v2:free","saved","org/new:free"}),
          "filtered selection, manual add and duplicate guard");
        field.Clear();
        panel.ShowModels(Enumerable.Range(1,1000).Select(n=>"model-"+n).ToArray());
        panel.UpdateLayout();
        Check(list.Items.Count==1003 && list.ItemContainerGenerator.ContainerFromIndex(999)==null &&
          panel.Result.Length==3 && site.models.Length==1,"virtualized refresh keeps pending edits isolated");
        var filter=Find<CheckBox>(panel).Single(c=>System.Windows.Automation.AutomationProperties.GetName(c).StartsWith("只看已选"));
        filter.IsChecked=true;
        filter.RaiseEvent(new RoutedEventArgs(CheckBox.ClickEvent));
        Check(list.Items.Count==3,"review selected models across filtered lists");
      } finally {panel.Close();}
      var cfg=Local.Load();
      // The previous fixture deliberately saved a stale desktop path. Keep
      // the offline probe on the fixture CLI, independent of AppX discovery.
      cfg.executable=System.IO.Path.Combine(Local.Root,"TestHost.exe");
      cfg.officialModels=SiteModels.OfficialIds(Local.Serialize(new {models=new[]{
        new {slug="gpt-6",visibility="list"},new {slug="hidden",visibility="hide"},
        new {slug="relay-0123456789abcdef01234567",visibility="list"},new {slug="gpt-6",visibility="list"}
      }}));
      var subscription=new SiteModels(null,cfg);
      try {
        Check(!Find<ComboBox>(subscription).Any() && !Find<Expander>(subscription).Any() &&
          !Find<Button>(subscription).Any(b=>System.Windows.Automation.AutomationProperties.GetName(b)=="测试连接"),
          "official models share the model-only picker");
        Check(subscription.Result.SequenceEqual(new[]{"gpt-6"}) && cfg.HasModels(),
          "subscription dialog keeps only unique native visible models and excludes Relay entries");
        subscription.ShowModels(new[]{"gpt-other"});
        Check(subscription.Result.SequenceEqual(cfg.officialModels),"official refresh preserves the saved selection");
      } finally {subscription.Close();}
      var connection=new Editor(site,cfg);
      try {
        ExpandTest(connection);
        var ws=Named<CheckBox>(connection,"优先使用 WebSocket");
        var field=Named<TextBox>(connection,"测试模型 ID");
        var test=Named<Button>(connection,"测试连接");
        Check(ws.IsChecked==false && !Local.Parse<Site>("{\"httpOnly\":false}").webSocket &&
          field.Text=="saved","new and legacy sites default to HTTP, with a saved model suggested for tests");
        CheckProbe(connection);
        ws.IsChecked=true;
        field.Text="bad id";
        Check(!test.IsEnabled && !Find<TextBlock>(connection).Any(t=>t.Text.Contains("预热成功")),
          "invalid test models block only the probe and remove stale results");
        field.Text=" manual/model-v2:free ";
        InvokeAndWait(connection,"测试连接");
        Check(Find<TextBlock>(connection).Any(t=>t.Text.Contains("预热成功")) &&
          ws.IsChecked==true && !site.webSocket && site.models.Single()=="saved",
          "a one-time model override tests the endpoint without changing the saved picker or preference");
        field.Clear();
        Check(test.IsEnabled && Find<TextBlock>(connection).Any(t=>t.Text.Contains("仅测试握手")),
          "clearing the probe model enables handshake-only testing");
        var address=Named<TextBox>(connection,"HTTPS 根地址");
        var key=Named<PasswordBox>(connection,"独立 API Key");
        var variable=Named<TextBox>(connection,"环境变量名");
        var enabled=Named<CheckBox>(connection,"启用此站点");
        address.Text="https://changed.example.org/v1";
        Check(!Named<Button>(connection,"新地址默认使用 HTTP").IsEnabled && !ws.IsEnabled && ws.IsChecked==false,
          "a replacement address cannot use the saved test or preference");
        address.Text=site.baseUrl+"/";
        Check(Named<Button>(connection,"展开测试").IsEnabled && ws.IsEnabled && ws.IsChecked==true,
          "restoring the saved address preserves the draft preference");
        key.Password="different";
        Check(!Named<Button>(connection,"保存并启用后可测试").IsEnabled,"unsaved key blocks the test");
        key.Clear();
        variable.Text="TEMPORARY_API_KEY";
        Check(!Named<Button>(connection,"保存并启用后可测试").IsEnabled,"unsaved credential source blocks the test");
        variable.Clear();
        enabled.IsChecked=false;
        Check(!Named<Button>(connection,"保存并启用后可测试").IsEnabled,"disabling the endpoint blocks the test immediately");
        enabled.IsChecked=true;
        Check(Named<Button>(connection,"展开测试").IsEnabled,"saved endpoint and credentials can be tested again");
      } finally {connection.Close();}
      var official=new InferenceDialog(cfg);
      try {
        ExpandTest(official);
        Check(!Find<WebSocketOption>(official).Single().Preferred && Named<TextBox>(official,"测试模型 ID").Text=="gpt-6","subscription has its own HTTP default and model");
        CheckProbe(official);
      } finally {official.Close();}
      site.webSocket=cfg.officialWebSocket=site.compactEndpoint=true;
      cfg.providers.Add(site);
      var restored=Local.Parse<Settings>(Local.Serialize(cfg));
      Check(restored.officialWebSocket && Local.Parse<Site>(Local.Serialize(restored.providers.Last().Worker())).webSocket,
        "WebSocket choices survive settings serialization and provider handoff");
      var empty=restored.providers.Last();
      Check(Local.Parse<Site>(Local.Serialize(empty.Worker())).compactEndpoint,"worker receives the compaction preference");
      empty.models=new string[0];
      var handshake=new Editor(empty,restored);
      try {
        ExpandTest(handshake);
        InvokeAndWait(handshake,"测试连接");
        Check(Find<WebSocketOption>(handshake).Single().Preferred && empty.compactEndpoint && empty.compactTarget==null &&
          Find<TextBlock>(handshake).Any(t=>t.Text.Contains("握手成功") && t.Text.Contains("未发送预热")),
          "without a model the test confirms the handshake only");
      } finally {handshake.Close();}
      empty.disabled=true;
      var disabled=new Editor(empty,restored);
      try {
        Named<CheckBox>(disabled,"启用此站点").IsChecked=true;
        Check(!Named<Button>(disabled,"保存并启用后可测试").IsEnabled && Find<WebSocketOption>(disabled).Single().Preferred,
          "disabled endpoints retain their preference and cannot be tested before saving");
      } finally {disabled.Close();}
      site.excludeFromAuto=true;
      var sites=new List<Site>{site};
      ImportDialog.Apply(sites,new List<Site>{new Site{id=site.id,baseUrl=site.baseUrl}});
      Check(sites[0].excludeFromAuto && sites[0].webSocket && sites[0].compactEndpoint && sites[0].models.SequenceEqual(site.models),
        "relinking the same endpoint preserves manual-only, models and WebSocket preferences");
      sites[0].compactEndpoint=false;
      sites[0].compactTarget="auto";
      ImportDialog.Apply(sites,new List<Site>{new Site{id=site.id,baseUrl=site.baseUrl}});
      var handed=Local.Parse<Site>(Local.Serialize(sites[0].Worker()));
      var editor=new SiteModels(handed,restored);
      try {
        editor.ShowModels(new[]{"fresh"});
        Check(!handed.compactEndpoint && handed.compactTarget=="auto" &&
          handed.excludeFromAuto && handed.webSocket,"handoff survives same-address import, worker transfer and model refresh");
      } finally {editor.Close();}
      ImportDialog.Apply(sites,new List<Site>{new Site{id=site.id,baseUrl="https://other.example.org/v1"}});
      Check(sites[0].excludeFromAuto && !sites[0].webSocket && !sites[0].compactEndpoint &&
        sites[0].compactTarget==null && sites[0].models.Length==0,
        "a replacement endpoint remains manual-only without inheriting models, transport or handoff");
    }
    static T Named<T>(DependencyObject parent,string name) where T:DependencyObject {
      return Find<T>(parent).Single(c=>System.Windows.Automation.AutomationProperties.GetName(c)==name);
    }
    // Drive the actual dashboard dialogs. The test process has a private
    // settings folder and event namespace, without a live account or worker.
    static void CheckConnectionSave() {
      var cfg=Local.Load();
      var site=new Site{id="test",baseUrl="https://north.example.org/v1",models=new[]{"saved"},
        compactTarget="compact",excludeFromAuto=true};
      site.Protect("picker-test");
      cfg.providers=new List<Site>{site};
      cfg.mode=site.id;
      cfg.officialModels=new[]{"official-model"};
      cfg.officialWebSocket=true;
      Local.Atomic(Local.Config,Local.Serialize(cfg));
      var panel=new Dashboard(false){ShowActivated=false,ShowInTaskbar=false,Opacity=0,
        WindowStartupLocation=WindowStartupLocation.Manual,Left=-5000,Top=-5000};
      // Save refreshes the panel. Keep it in connected mode throughout
      // the test so it never launches discovery for a detached dashboard.
      var state=new State{mode=site.id,login="chatgpt",ready=true,usable=new[]{site.id}};
      using(var controller=new System.Threading.Mutex(false,Local.Scope))
      using(var changed=new System.Threading.EventWaitHandle(false,System.Threading.EventResetMode.AutoReset,Local.Scope+".configure"))
      try {
        Local.Atomic(Local.Status,Local.Serialize(state));
        panel.Render(cfg,state);
        panel.Show();
        Action<string,Action<Ui>,string> open=(label,edit,submit)=>{
          var button=Named<Button>(panel,label);
          panel.Dispatcher.BeginInvoke(new Action(()=>{
            var dialog=(Ui)panel.OwnedWindows[0];
            edit(dialog);
            Named<Button>(dialog,submit).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
          }));
          button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        };
        Check(!Find<Button>(panel).Any(b=>System.Windows.Automation.AutomationProperties.GetName(b).Contains("连接")),
          "no separate connection buttons on the dashboard");
        Action<Ui> toggle=d=>{
          var option=Find<WebSocketOption>(d).Single();
          option.Preferred=!option.Preferred;
          ExpandTest(d);
          Named<TextBox>(d,"测试模型 ID").Text="temporary";
        };
        open("编辑 test",toggle,"取消");
        open("编辑 test",ExpandTest,"保存站点");
        open("推理设置",d=>{},"保存");
        Check(!changed.WaitOne(0) && !Local.Load().providers[0].webSocket,"cancel and unchanged connection do not reconfigure");
        open("编辑 test",toggle,"保存站点");
        var saved=Local.Load();
        Check(changed.WaitOne(0) && saved.providers[0].webSocket && saved.officialWebSocket &&
          saved.providers[0].models.Single()=="saved" && saved.providers[0].compactTarget=="compact" &&
          saved.providers[0].secret==site.secret && saved.providers[0].excludeFromAuto && saved.mode==site.id,
          "site preference leaves the credential, compaction, models and route intact");
        open("推理设置",d=>{
          toggle(d);
          Local.Change(c=>c.weekReserve=17);
        },"保存");
        saved=Local.Load();
        Check(changed.WaitOne(0) && !saved.officialWebSocket && saved.providers[0].webSocket &&
          saved.weekReserve==17 && saved.officialModels.Single()=="official-model","official preference preserves reserve and model edits");
        open("编辑 test",d=>{
          toggle(d);
          Local.Change(c=>{
            c.providers[0].models=new[]{"kept"};
            c.providers[0].compactTarget="auto";
            c.providers[0].Protect("rotated");
          });
        },"保存站点");
        saved=Local.Load();
        Check(!saved.providers[0].webSocket && saved.providers[0].models.Single()=="kept" &&
          saved.providers[0].compactTarget=="auto" && saved.providers[0].ReadKey()=="rotated",
          "a transport edit preserves concurrent model, compaction and key changes");
        open("配置 test 的模型，已选 1 个",d=>{
          Named<TextBox>(d,"筛选列表或输入完整模型 ID").Text="extra";
          Named<Button>(d,"添加").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
          Local.Change(c=>c.providers[0].webSocket=true);
        },"保存模型");
        saved=Local.Load();
        Check(saved.providers[0].models.SequenceEqual(new[]{"extra","kept"}) && saved.providers[0].webSocket,
          "saving models cannot overwrite an intervening connection change");
      } finally {panel.Close();System.IO.File.Delete(Local.Status);}
    }
    static Site SaveSite(Editor editor) {
      var save=Named<Button>(editor,"保存站点");
      editor.ShowInTaskbar=false;
      editor.WindowStartupLocation=WindowStartupLocation.Manual;
      editor.Left=editor.Top=-5000;
      editor.Dispatcher.BeginInvoke(new Action(()=>{
        save.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        if(editor.IsVisible)editor.Close();
      }));
      if(editor.ShowDialog()!=true)throw new Exception("unable to save site");
      return Local.Parse<Site>(Local.Serialize(editor.Result));
    }
    static void CheckCompaction() {
      var sites=new List<Site>();
      var cfg=new Settings{providers=sites};
      var add=new Editor(null,cfg);
      var preference=Named<CheckBox>(add,"优先使用 WebSocket");
      Check(preference.IsChecked==false && !Named<Button>(add,"保存并启用后可测试").IsEnabled,
        "a new endpoint defaults to HTTP and cannot be probed before save");
      preference.IsChecked=true;
      Named<TextBox>(add,"站点 ID").Text="north";
      Named<TextBox>(add,"HTTPS 根地址").Text="https://north.example.org/v1";
      Named<PasswordBox>(add,"独立 API Key").Password="picker-test";
      const string group="上下文压缩",native="本站压缩（默认）",standalone="本站独立接口",
        via="仅委托压缩",follow="委托压缩和续聊";
      Func<Expander,string,bool> selected=(area,label)=>
        Find<RadioButton>(area).Single(b=>b.IsChecked==true)==Named<RadioButton>(area,label) &&
        System.Windows.Automation.AutomationProperties.GetHelpText(area)==label;
      Func<Expander,TextBlock> notice=area=>Find<TextBlock>(area).Single(t=>t.Text.Contains("完整历史"));
      var section=Named<Expander>(add,group);
      var summary=Find<TextBlock>((DependencyObject)section.Header).Single(t=>t.Text==native);
      Check(!section.IsExpanded && selected(section,native) && Find<RadioButton>(section).Count()==4,
        "compaction starts with the native default and four mutually exclusive choices");
      Check(summary.Visibility==Visibility.Visible && notice(section).Visibility==Visibility.Collapsed,
        "a collapsed native setting shows the current choice without a delegation warning");
      section.IsExpanded=true;
      Check(summary.Visibility==Visibility.Collapsed && Find<RadioButton>(section).All(b=>b.ToolTip!=null &&
        !String.IsNullOrEmpty(System.Windows.Automation.AutomationProperties.GetHelpText(b))),
        "expanded choices avoid a duplicate title and include accessible help");
      Named<RadioButton>(section,standalone).IsChecked=true;
      Check(selected(section,standalone) && Find<TextBlock>(section).Any(t=>t.Text.Contains("/responses/compact")) &&
        notice(section).Visibility==Visibility.Collapsed,
        "standalone compaction identifies the endpoint and keeps history on site");
      Named<RadioButton>(section,via).IsChecked=true;
      var warning=notice(section);
      Check(selected(section,via) && warning.Visibility==Visibility.Visible && warning.Text.Contains("计费") &&
        warning.TextWrapping==TextWrapping.Wrap && warning.ToolTip.ToString().Contains("预留") &&
        Find<TextBlock>(Named<RadioButton>(section,via)).Any(t=>t.Text.Contains("回本站续聊")),
        "compact-only delegation explains the return route, history sharing and billing");
      section.IsExpanded=false;
      Check(summary.Visibility==Visibility.Visible && summary.Text==via,"collapsing shows the pending compaction choice");
      var site=SaveSite(add);
      Check(site.webSocket && site.compactTarget=="compact" && !site.compactEndpoint &&
        Local.Parse<Site>(Local.Serialize(site.Worker())).compactTarget=="compact","new site delegates only compaction");
      site.models=new[]{"saved"};
      site.excludeFromAuto=site.webSocket=true;
      sites.Add(site);
      var edit=new Editor(site,cfg);
      section=Named<Expander>(edit,group);
      Check(selected(section,via),"reopen compact-only choice");
      section.IsExpanded=true;
      Named<RadioButton>(section,follow).IsChecked=true;
      Check(selected(section,follow) && site.compactTarget=="compact" && notice(section).Visibility==Visibility.Visible &&
        Find<TextBlock>(Named<RadioButton>(section,follow)).Any(t=>t.Text.Contains("带摘要") && t.Text.Contains("HTTP")),
        "automatic continuation explains subsequent routing before save");
      site=SaveSite(edit);
      sites[0]=site;
      Check(site.compactTarget=="auto" && !site.compactEndpoint && site.webSocket && site.excludeFromAuto &&
        site.models.Single()=="saved","saving automatic continuation preserves other site options");
      edit=new Editor(site,cfg);
      section=Named<Expander>(edit,group);
      Check(selected(section,follow),"existing automatic continuation is restored");
      var url=Named<TextBox>(edit,"HTTPS 根地址");
      section.IsExpanded=true;
      url.Text="https://changed.example.org/v1";
      Check(!section.IsEnabled && !section.IsExpanded && System.Windows.Automation.AutomationProperties.GetHelpText(section).Contains("新地址"),
        "editing a replacement address disallows inheriting delegation");
      url.Text=site.baseUrl;
      Check(section.IsEnabled && selected(section,follow),"restoring the same address restores its option");
      section.IsExpanded=true;
      Named<RadioButton>(section,standalone).IsChecked=true;
      Check(notice(section).Visibility==Visibility.Collapsed,"returning to on-site compaction clears the delegation warning");
      site=SaveSite(edit);
      sites[0]=site;
      Check(site.compactEndpoint && site.compactTarget==null,"standalone compaction clears cross-provider routing");
      edit=new Editor(site,cfg);
      section=Named<Expander>(edit,group);
      Check(selected(section,standalone),"existing standalone setting is restored");
      Named<RadioButton>(section,native).IsChecked=true;
      site=SaveSite(edit);
      Check(!site.compactEndpoint && site.compactTarget==null,"native compaction can be restored");
    }
    static void CheckForms() {
      foreach(bool enabled in new[]{false,true}) {
        var reserve=new InferenceDialog(enabled?new Settings{codexIm=true,officialWebSocket=true}:Local.Parse<Settings>("{}"));
        try {
          var im=Find<CheckBox>(reserve).Single(c=>System.Windows.Automation.AutomationProperties.GetName(c).Contains("Codex IM"));
          var official=Named<CheckBox>(reserve,"官方订阅优先使用 WebSocket");
          Check(im.IsChecked==enabled && official.IsChecked==enabled,"IM and subscription preferences in inference settings: "+enabled);
          var input=Find<TextBox>(reserve).First();
          var save=Find<Button>(reserve).Single(b=>System.Windows.Automation.AutomationProperties.GetName(b)=="保存");
          input.Text="100";
          Check(input.MaxLength!=2 && !save.IsEnabled,"out-of-range reserve stays invalid instead of being truncated");
          input.Text="-1";
          Check(!save.IsEnabled,"negative reserve cannot be saved");
          input.Text="0";
          Check(save.IsEnabled && reserve.FiveHour==0,"zero switches off one reserve window");
          var reset=Find<Button>(reserve).Single(b=>System.Windows.Automation.AutomationProperties.GetName(b)=="恢复默认");
          reset.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
          Check(im.IsChecked==false && official.IsChecked==false && reserve.FiveHour==Settings.DefaultFiveHour,"defaults restore reserve, HTTP and IM opt-out");
        } finally {reserve.Close();}
      }
      var site=new Site{id="North",baseUrl="https://north.example.com/v1",inline=true,imported=true};
      var sites=new List<Site>{site};
      foreach(var old in new[]{site,null}) {
        var editor=new Editor(old,new Settings{providers=sites,mode=old==null?"auto":old.id});
        try {
          var root=(FrameworkElement)editor.Content;
          var size=new Size(editor.Width,330);
          root.Measure(size);root.Arrange(new Rect(size));root.UpdateLayout();
          var buttons=Find<Button>(root).ToList();
          var exclude=Find<CheckBox>(root).Single(c=>System.Windows.Automation.AutomationProperties.GetName(c)=="不参与自动选择");
          var on=Find<CheckBox>(root).Single(c=>System.Windows.Automation.AutomationProperties.GetName(c)=="启用此站点");
          Check(exclude.IsChecked==false && exclude.IsEnabled,"automatic selection remains enabled by default");
          exclude.IsChecked=true;
          on.IsChecked=false;
          Check(!exclude.IsEnabled && exclude.IsChecked==true && !site.excludeFromAuto,
            "disabling a site keeps its manual choice local until saved");
          on.IsChecked=true;
          Func<string,Button> button=name=>buttons.SingleOrDefault(b=>System.Windows.Automation.AutomationProperties.GetName(b)==name);
          var save=button("保存站点");
          var remove=button("移除站点");
          var scroll=Find<ScrollViewer>(root).Single();
          var pos=save.TranslatePoint(new Point(),root);
          scroll.ScrollToEnd();root.UpdateLayout();
          Check(scroll.VerticalOffset>0 && pos==save.TranslatePoint(new Point(),root) &&
            pos.Y+save.ActualHeight<=size.Height && pos.X>size.Width*.7,"save stays visible as the editor scrolls");
          if(old==null)Check(remove==null,"adding a site has no removal target");
          else {
            var start=remove.TranslatePoint(new Point(),root);
            Check(start.X<35 && start.Y==pos.Y && remove.ActualWidth>0 && remove.ActualWidth<=120,
              "remove site is a compact left action");
            var hit=VisualTreeHelper.HitTest(root,new Point(size.Width/2,pos.Y+save.ActualHeight/2));
            Check(hit!=null && !buttons.Any(b=>b==hit.VisualHit || b.IsAncestorOf(hit.VisualHit)),
              "space between removal and save actions does not trigger a button");
          }
        } finally {editor.Close();}
      }
      var dialog=new ImportDialog(new Discovery{sites=sites},new List<Site>());
      try {
        var option=Find<CheckBox>(dialog).Single(c=>System.Windows.Automation.AutomationProperties.GetName(c)==site.id);
        var manual=Find<CheckBox>(dialog).Single(c=>c!=option);
        var apply=Find<Button>(dialog).Single(b=>System.Windows.Automation.AutomationProperties.GetName(b)=="关联所选站点");
        foreach(bool on in new[]{false,true,false}) {
          option.IsChecked=on;
          Check(apply.IsEnabled==on && manual.IsEnabled==on,"import action and exclusion follow selection: "+on);
          if(on)manual.IsChecked=true;
        }
        Check(site.excludeFromAuto && Local.Parse<Site>(Local.Serialize(site.Worker())).excludeFromAuto,
          "a new import can be excluded from the first worker configuration");
      } finally {dialog.Close();}
    }
    [STAThread] static int Main() {
      try {
        CheckCaption(false);
        CheckCaption(true);
        CheckForms();
        CheckCompaction();
        CheckModels();
        CheckConnectionSave();
        Check(Site.ValidId("site-A_1") && !Site.ValidId("Official") && !Site.ValidId(new string('a',33)) &&
          !Site.ValidEndpoint("https://north.example.com/v1/responses/") &&
          !Site.ValidEndpoint("https://north.example.com/v1?token=example"),"station IDs and root addresses validate independently");
        const string endpoint="https://north.example.org/v1";
        var original=new Site{baseUrl=endpoint};
        original.Protect("fixture");
        var changed=new Site{baseUrl=endpoint,envKey="RELAY_TEST_NEVER_SET_API_KEY"};
        Check(Editor.Credentials(changed,original,"")==null && String.IsNullOrEmpty(changed.secret) && changed.ReadKey()=="",
          "selecting an environment variable drops the old encrypted key");
        Check(Editor.Credentials(changed,original,"other")!=null,"two credential sources cannot be saved together");
        var same=new Site{baseUrl=endpoint,envKey=""};
        Check(Editor.Credentials(same,original,"")==null && same.ReadKey()=="fixture","empty password retains a saved key at the same endpoint");
        var moved=new Site{baseUrl="https://different.example.org/v1",envKey=""};
        Check(Editor.Credentials(moved,original,"")!=null && moved.ReadKey()=="","no secret reuse after an address change");
        Check(!Site.AllowedVariable("GITHUB_API_KEY") && !Site.AllowedVariable("OPENAI_API_KEY") &&
          !Site.AllowedVariable("PATH") && Site.AllowedVariable("NORTH_API_KEY"),"local and imported environment variable boundaries");
        var box=new StackPanel{Width=520};
        var view=new ScrollViewer{Content=box,Width=550,Height=230};
        var sites=new List<Site>{
          new Site{id="north",baseUrl="https://north.example.org/v1",envKey="NORTH_API_KEY"},
          new Site{id="orbit",baseUrl="https://orbit.example.org/v1",disabled=true},
          new Site{id="studio",baseUrl="https://studio.example.org/v1",imported=true}
        };
        var cfg=new Settings{prefix="/0123456789abcdef0123456789abcdef/codex",port=49165,mode="north",providers=sites};
        int writes=0;
        var list=new PriorityList(box,view,(from,to)=>{
          PriorityList.Reorder(sites,sites.Select(s=>s.id).ToArray(),from,to);
          Local.Atomic(Local.Config,Local.Serialize(cfg));
          writes++;
        });
        Action render=()=>{
          list.Clear();
          foreach(var site in sites)list.Add(site.id,Ui.Txt(site.id),Ui.IconButton("edit","Edit",()=>{}),true);
          view.Measure(new Size(550,230));
          view.Arrange(new Rect(0,0,550,230));view.UpdateLayout();
        };
        render();
        var handle=GripAt(box,23,32);
        Check(handle!=null && handle.Focusable && handle.ActualWidth<=30 && handle.ActualHeight<=36 &&
          System.Windows.Automation.AutomationProperties.GetName(handle).Contains("north"),
          "only the compact left grip is focusable for keyboard ordering");
        Check(new[]{5,42,54,80,110,240,480}.All(x=>GripAt(box,x,32)==null) &&
          GripAt(box,23,8)==null && GripAt(box,23,56)==null && GripAt(box,23,96)!=null,
          "rank, name, blank space, actions and vertical margins are outside the drag target");
        var host=new Window{Content=view,ShowActivated=false,ShowInTaskbar=false,Opacity=0,
          WindowStartupLocation=WindowStartupLocation.Manual,Left=-5000,Top=-5000};
        host.Show();host.UpdateLayout();
        try {
          var down=new MouseButtonEventArgs(Mouse.PrimaryDevice,Environment.TickCount,MouseButton.Left)
            {RoutedEvent=UIElement.MouseLeftButtonDownEvent};
          handle.RaiseEvent(down);
          Check(down.Handled && list.Active && !handle.IsKeyboardFocused,
            "a mouse press captures the row without claiming keyboard focus");
          list.Finish(false);
          list.Begin(0,32);
          list.Preview(new Point(23,112));
          list.Finish(list.Preview(new Point(23,37)));
          Check(writes==0 && !list.Active && !box.IsMouseCaptured && !handle.IsKeyboardFocused &&
            handle.BorderBrush!=Ui.B(Ui.Teal) && !box.ForceCursor &&
            box.Children.Cast<Border>().All(b=>((TranslateTransform)b.RenderTransform).Y==0),
            "returning to the same slot clears the focus ring, capture and preview without saving");
        } finally {host.Content=null;host.Close();}
        list.Begin(0,32);
        list.Finish(list.Preview(new Point(80,33)));
        Check(writes==0 && !list.Active,"a click is not a reorder");
        list.Begin(0,32);
        Check(list.Preview(new Point(80,157)) &&
          ((TranslateTransform)box.Children[1].RenderTransform).Y==-64 && writes==0,"live drag preview before drop");
        Check(list.Preview(new Point(80,150)) &&
          ((TranslateTransform)box.Children[0].RenderTransform).Y==118,"grip follows pointer within a target slot");
        list.Finish(false);
        Check(writes==0 && ((TranslateTransform)box.Children[1].RenderTransform).Y==0,"cancel resets rows");
        list.Begin(0,32);
        list.Finish(list.Preview(new Point(-20,150)));
        Check(writes==0,"outside release cancels");
        list.Begin(0,32);
        list.Finish(list.Preview(new Point(80,162)));
        var saved=Local.Load();
        Check(writes==1 && saved.providers[2].id=="north" && saved.providers[0].disabled &&
          saved.providers[2].envKey=="NORTH_API_KEY" && saved.mode=="north",
          "move first to last once, persist and retain pinned mode + site properties");
        render();
        list.Begin(2,155);list.Finish(list.Preview(new Point(80,11)));
        Check(writes==2 && Local.Load().providers[0].id=="north","move last to first");
        bool mismatch=false;
        try{PriorityList.Reorder(sites,new[]{"obsolete"},0,1);}catch(InvalidOperationException){mismatch=true;}
        Check(mismatch && sites[0].id=="north","stale list rejected");
        list.Begin(0,30);list.Preview(new Point(80,98));list.Clear();
        Check(!list.Active && writes==2,"refresh cancels a stale gesture");
        list.Add("only",Ui.Txt("only"),Ui.IconButton("edit","Edit",()=>{}),false);
        view.Measure(new Size(550,230));view.Arrange(new Rect(0,0,550,230));view.UpdateLayout();
        Check(GripAt(box,23,32)==null,"a single site has no drag target");
        return 0;
      } catch(Exception ex){Console.WriteLine(ex);return 1;}
    }
  }
}
