using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Media;
using System.Windows.Shapes;
using System.Windows.Threading;

namespace CodexRelay {
  class Dashboard : Ui {
    Settings cfg;
    State state;
    readonly StackPanel list=new StackPanel();
    readonly Grid gauges=new Grid();
    readonly UniformGrid routes=new UniformGrid{Columns=3};
    readonly TextBlock updated=Txt("",12,"#AEBED2"),status=Txt("",13,Gray),recent=Txt("",12,Gray);
    readonly Button refresh,follow;
    readonly TextBlock reserveSummary=Txt("",13,Gray);
    readonly TextBlock warning=Paragraph("",Red);
    readonly DispatcherTimer timer=new DispatcherTimer{Interval=TimeSpan.FromSeconds(1)};
    readonly EventWaitHandle activate;
    EventWaitHandle shutdown;
    DateTime lastSettings,lastStatus,lastSources;
    string gaugeStamp,uiStamp,routeWarning="";
    Button import;
    bool busy;
    public static void Open() {
      bool created;
      using(var show=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".activate"))
      using(var mutex=new Mutex(true,Local.Scope+".panel",out created)) {
        if(!created){show.Set();return;}
        var app=new Application();
        try {app.Run(new Dashboard(show,true));}
        catch {MessageBox.Show("无法加载面板，请检查配置及安装文件。","Codex Relay");}
      }
    }
    public Dashboard(EventWaitHandle show,bool live):base("Codex Relay",660) {
      activate=show;
      follow=Btn("",ToggleFollow,"Transparent");
      follow.Padding=new Thickness(0);
      follow.ToolTip="开启后随桌面应用启动。退出 30 秒且没有连接时休眠。关闭后服务始终运行。";
      Tools.Children.Insert(0,Gap(follow,0,0,14,0));
      var summary=new StackPanel();
      refresh=IconButton("refresh","刷新额度和密钥",()=>{Local.Signal(".refresh");updated.Text="正在刷新…";gaugeStamp=null;},"#D4E0EF");
      summary.Children.Add(Pair(Txt("ChatGPT 订阅",15,White,true),Row(updated,Gap(refresh,6))));
      gauges.ColumnDefinitions.Add(new ColumnDefinition());
      gauges.ColumnDefinitions.Add(new ColumnDefinition());
      summary.Children.Add(Gap(gauges,0,10,0,5));
      var band=Box(summary,Ink,0,17,Ink);
      band.Padding=new Thickness(21,12,14,16);
      band.Background=new LinearGradientBrush(Color.FromRgb(32,54,81),Color.FromRgb(15,29,51),18);
      Body.Children.Add(band);
      var routing=new StackPanel();
      routing.Children.Add(Pair(Txt("推理方式",16,Ink,true),status));
      routing.Children.Add(Gap(Box(routes,Pale,4,11,Pale),0,13));
      routing.Children.Add(Gap(Pair(reserveSummary,Btn("预留设置",ChangeReserve,Pale,Ink,"gear")),0,9));
      routing.Children.Add(warning);
      Body.Children.Add(Gap(Box(routing),0,14));
      import=Btn("从 Codex 导入",Import,White,Ink,"import");
      var add=Btn("添加",()=>Edit(null),Teal,White,"plus");
      Body.Children.Add(Gap(Pair(Txt("备用站点",16,Ink,true),Row(import,Gap(add,8))),1,20,1,11));
      Body.Children.Add(Box(list,White,0));
      Body.Children.Add(Gap(Pair(Row(Symbol("time",Gray,15),Gap(recent,6)),Txt("自动模式按列表顺序尝试",12,Gray)),1,15,1));
      if(live) {
        shutdown=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".closePanel");
        timer.Tick+=(s,e)=>Refresh(false);
        Closed+=(s,e)=>{timer.Stop();shutdown.Dispose();};
        Loaded+=(s,e)=>{Refresh(true);timer.Start();Local.Signal(".refresh");};
      }
    }
    static string Clock(long seconds,string format) {
      if(seconds<=0)return "—";
      return DateTimeOffset.FromUnixTimeSeconds(seconds).ToLocalTime().ToString(format);
    }
    void Refresh(bool force) {
      if(shutdown!=null && shutdown.WaitOne(0)){Close();return;}
      if(activate!=null && activate.WaitOne(0)){WindowState=WindowState.Normal;Activate();}
      try {
        var f=File.GetLastWriteTimeUtc(Local.Config);
        var r=File.GetLastWriteTimeUtc(Local.Status);
        var c=File.GetLastWriteTimeUtc(Local.CodexConfig);
        if(force || f!=lastSettings) {cfg=Local.Load();lastSettings=f;uiStamp=null;}
        if(force || r!=lastStatus) {
          state=r.Year<2000?new State():Local.Parse<State>(File.ReadAllText(Local.Status));
          lastStatus=r;
        }
        if(!busy && (force || c!=lastSources)) {lastSources=c;Detect();}
        Render(cfg,state);
      }catch {status.Text="正在同步本机服务…";}
    }
    async void Detect() {
      if(busy)return;
      busy=true;
      try {
        var result=await System.Threading.Tasks.Task.Run(()=>Local.Scan(cfg.node,Local.Root));
        routeWarning=result.Warning(cfg,result.custom?File.ReadAllText(Local.CodexConfig):"");
        int count=result.sites.Count(s=>!cfg.providers.Any(p=>p.Matches(s)));
        var controls=((StackPanel)import.Content).Children;
        ((TextBlock)controls[1]).Text=count==0?"从 Codex 导入":"从 Codex 导入  ·  "+count;
      }catch{routeWarning="无法确认模型入口。请检查 Codex 用户配置或重新运行安装程序。";}
      finally {busy=false;}
    }
    public void Render(Settings settings,State snapshot) {
      cfg=settings;state=snapshot??new State();
      var q=state.quota;
      string g=Local.Serialize(q)+"|"+(Local.Now/60).ToString()+"|"+state.ready;
      if(g!=gaugeStamp) {
        gaugeStamp=g;
        gauges.Children.Clear();
        for(int i=0;i<2;i++){
          var w=q==null || q.windows==null?null:q.windows.FirstOrDefault(p=>p.mins==(i==0?300:10080));
          var block=Gauge(w,i==0?"5 小时额度":"每周额度",i==0?Signal:Amber);
          if(i==1)Gap(block,12);
          Grid.SetColumn(block,i);gauges.Children.Add(block);
        }
        updated.Text=q==null || q.updated==0?"等待读取额度":
          (Local.Now-q.updated>300?"上次读取 ":"更新于 ")+Clock(q.updated,"HH:mm:ss");
      }
      string next=cfg.mode=="auto"?"自动 · 官方优先":cfg.mode=="official"?"仅使用官方":"已固定 "+cfg.mode;
      bool switched=q!=null && q.until>Local.Now && !String.IsNullOrEmpty(q.reason);
      bool exhausted=switched && q.reason=="exhausted";
      if(cfg.mode=="auto" && switched) {
        string reason=exhausted?"额度已用尽":"已到预留线";
        next=reason+(state.usable!=null && state.usable.Length>0?" · 优先 "+state.usable[0]:" · 无可用站点");
      } else if(cfg.mode!="official" && cfg.mode!="auto" && state.usable!=null && !state.usable.Contains(cfg.mode)) {
        next="固定站点不可用 · 请检查密钥";
      }
      reserveSummary.Text="自动预留    5 小时 "+ShowReserve(cfg.fiveHourReserve)+"    ·    每周 "+ShowReserve(cfg.weekReserve);
      warning.Text=routeWarning!=""?routeWarning:exhausted?"官方额度已用尽。若客户端已禁止发送新消息，Relay 无法接收请求。":"";
      warning.Visibility=warning.Text!=""?Visibility.Visible:Visibility.Collapsed;
      if(routeWarning!="")next="请检查 Codex 配置";
      string live=state.ready?next:state.phase=="sleep"?"待机 · 收到请求时唤醒":state.phase=="retry"?"重试连接中":"正在启动…";
      status.Text="●  "+live;status.Foreground=B(state.ready?Teal:Gray);
      var a=state.last;
      string msg=a==null?"":a.kind=="quota"?"额度已用尽":a.kind=="http"?"HTTP "+a.code:
        a.kind=="context"?"上下文无法转发":a.kind=="rejected"?"请求被拒绝 "+a.code:
        a.kind=="account"?"账号未确认":a.kind=="redirect"?"已阻止跳转":"连接异常";
      recent.Text=a==null?"等待首次推理":"最近推理    "+Clock(a.at,"HH:mm:ss")+"    "+(a.site=="official"?"官方":a.site)+"    "+msg;
      string u=cfg.mode+cfg.alwaysOn+Local.Serialize(state.usable);
      if(u==uiStamp)return;
      uiStamp=u;
      var toggle=new Border{Background=B(cfg.alwaysOn?"#BAC5D0":Teal),Padding=new Thickness(3),
        Width=32,Height=19,CornerRadius=new CornerRadius(11)};
      toggle.Child=new Ellipse{Width=13,Height=13,Fill=B(White),HorizontalAlignment=cfg.alwaysOn?HorizontalAlignment.Left:HorizontalAlignment.Right};
      follow.Content=Row(Txt("跟随 Codex",13,Gray,true),Gap(toggle,8));
      routes.Children.Clear();
      routes.Children.Add(ModeButton("自动选择","auto",cfg.mode=="auto",()=>ChangeMode("auto")));
      routes.Children.Add(ModeButton("仅官方","shield",cfg.mode=="official",()=>ChangeMode("official")));
      routes.Children.Add(ModeButton("固定站点  ▾","pin",cfg.mode!="auto"&&cfg.mode!="official",Choose));
      list.Children.Clear();
      for(int i=0;i<cfg.providers.Count;i++){
        int index=i;Site p=cfg.providers[i];
        if(i>0)list.Children.Add(Gap(Separator(),17,0,17));
        var rank=Txt((i+1).ToString("00"),13,Gray,true);rank.Width=35;
        var name=Txt(p.id,15,Ink,true);
        name.MaxWidth=200;name.HorizontalAlignment=HorizontalAlignment.Left;
        var detail=Txt(new Uri(p.baseUrl).Authority,12,Gray);
        detail.MaxWidth=260;detail.ToolTip=p.baseUrl;detail.HorizontalAlignment=HorizontalAlignment.Left;
        var label=new StackPanel();
        label.Children.Add(name);label.Children.Add(Gap(detail,0,3));
        bool ok=Usable(p);
        string source=p.Source();
        if(ok && source=="缺少密钥")source="环境变量";
        if(!p.disabled && !ok && source!="缺少密钥")source="检查配置";
        var badge=Pill(source,ok?Teal:p.disabled?Gray:Red,ok?Mint:p.disabled?Soft:"#FFF1E6");
        badge.ToolTip=p.inline?"由 Codex 用户配置提供":p.envKey;
        var up=IconButton("up","提高优先级",()=>Move(index,-1));
        var down=IconButton("down","降低优先级",()=>Move(index,1));
        up.IsEnabled=i>0;down.IsEnabled=i+1<cfg.providers.Count;
        var edit=IconButton("edit","编辑 "+p.id,()=>Edit(p));
        var row=Pair(Row(rank,label),Row(Gap(badge,0,0,14),up,down,Gap(edit,4)));
        list.Children.Add(Gap(row,18,11,13,11));
      }
      if(cfg.providers.Count==0) {
        list.Children.Add(Gap(Paragraph("还没有备用站点。导入 Codex 的服务商，或添加支持 Responses API 的 HTTPS 地址。"),20,19,20,19));
      }
    }
    bool Usable(Site s) {
      return !s.disabled && (state.usable!=null ? state.usable.Contains(s.id):s.inline||s.ReadKey()!="");
    }
    static StackPanel Gauge(Period w,string name,string color) {
      bool known=w!=null && (w.reset==0||w.reset>Local.Now);
      int left=known?(int)Math.Round(100-w.used):0;
      const double r=34;
      var ring=new Grid{Width=80,Height=80};
      ring.Children.Add(new Ellipse{Width=68,Height=68,Stroke=B("#38506A"),StrokeThickness=6});
      if(left>0) {
        var arc=new Ellipse{Width=68,Height=68,Stroke=B(color),StrokeThickness=6,StrokeStartLineCap=PenLineCap.Round,
          StrokeEndLineCap=PenLineCap.Round,RenderTransformOrigin=new Point(.5,.5),RenderTransform=new RotateTransform(-90)};
        if(left<100)arc.StrokeDashArray=new DoubleCollection{2*Math.PI*(r-3)*left/600,100};
        ring.Children.Add(arc);
      }
      var amount=Txt(known?left+"%":"—",19,White,true);
      amount.HorizontalAlignment=HorizontalAlignment.Center;ring.Children.Add(amount);
      var data=new StackPanel{VerticalAlignment=VerticalAlignment.Center};
      data.Children.Add(Txt(name+"剩余",14,White,true));
      data.Children.Add(Gap(Txt(known && w.reset>0?Clock(w.reset,"MM-dd HH:mm")+" 重置":"等待更新",12,"#BDCCDF"),0,6));
      return Row(ring,Gap(data,10));
    }
    static Button ModeButton(string title,string key,bool selected,Action choose) {
      var button=Btn(title,choose,selected?White:"Transparent",selected?Teal:Gray,key);
      button.Height=36;return button;
    }
    void Save(Action<Settings> edit) {
      try {Local.Change(edit);Refresh(true);}
      catch {Warn("设置未保存。请核对站点地址、名称及文件权限。");}
    }
    void ToggleFollow(){Save(c=>c.alwaysOn=!c.alwaysOn);}
    static string ShowReserve(int value){return value==0?"关闭":value+"%";}
    void ChangeReserve() {
      var dialog=new ReserveDialog(cfg);
      Modal(this,dialog);
      if(dialog.DialogResult!=true)return;
      Save(c=>{c.fiveHourReserve=dialog.FiveHour;c.weekReserve=dialog.Week;});
      Local.Signal(".refresh");
    }
    void ChangeMode(string id){Save(c=>c.mode=id);}
    void Choose() {
      var menu=new ContextMenu{Placement=PlacementMode.Bottom,PlacementTarget=routes.Children[2],MinWidth=182,FontFamily=Sans,FontSize=14};
      foreach(var p in cfg.providers) {
        var item=new MenuItem{Header=p.id,IsChecked=cfg.mode==p.id,IsEnabled=Usable(p)};
        item.Click+=(s,e)=>ChangeMode(p.id);
        menu.Items.Add(item);
      }
      if(menu.Items.Count==0){Import();return;}
      menu.IsOpen=true;
    }
    void Move(int i,int by){
      Save(c=>{var p=c.providers[i];c.providers.RemoveAt(i);c.providers.Insert(i+by,p);});
    }
    void Edit(Site site) {
      var editor=new Editor(site,cfg.providers);
      Modal(this,editor);
      if(editor.DialogResult!=true)return;
      Save(c=>{
        int i=site==null?-1:c.providers.FindIndex(x=>x.id==site.id);
        if(i>=0 && editor.Result==null)c.providers.RemoveAt(i);
        else if(i>=0)c.providers[i]=editor.Result;
        else if(editor.Result!=null)c.providers.Add(editor.Result);
      });
    }
    void Import() {
      try {
        var data=Local.Scan(cfg.node,Local.Root);
        var dialog=new ImportDialog(data,cfg.providers);
        Modal(this,dialog);
        if(dialog.DialogResult!=true)return;
        Save(c=>ImportDialog.Apply(c.providers,dialog.Selected));
      }catch {Warn("无法读取 Codex 用户配置。请检查 config.toml 的格式。");}
    }
  }
}
