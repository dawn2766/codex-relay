using System;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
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
    readonly PriorityList priority;
    readonly Grid gauges=new Grid();
    readonly UniformGrid routes=new UniformGrid{Columns=3};
    readonly TextBlock updated=Txt("",12,"#AEBED2"),status=Txt("",13,Gray),recent=Txt("",12,Gray);
    readonly Button refresh,follow,enable,quit,close;
    readonly Border subscription,routingCard,directCard;
    readonly StackPanel bottom;
    readonly TextBlock provider=Txt("",19,White,true),directNote=Paragraph("","#C6D6E8");
    Discovery catalog;
    DateTime lastUser;
    bool scanning,scanFailed,connecting;
    readonly TextBlock reserveSummary=Txt("",13,Gray);
    readonly TextBlock warning=Paragraph("",Red);
    readonly DispatcherTimer timer=new DispatcherTimer{Interval=TimeSpan.FromSeconds(3)};
    readonly Button import;
    DateTime lastSettings,lastStatus;
    string gaugeStamp,uiStamp,requested,shownMode;
    bool saving,closeAfterSave;
    readonly Notification published,activate,shutdown;
    public static void Open() {
      bool created;
      using(var mutex=new Mutex(true,Local.Scope+".panel",out created)) {
        if(!created){Local.Signal(".activate");return;}
        var app=new Application();
        try {app.Run(new Dashboard(true));}
        catch {MessageBox.Show("无法加载面板，请检查配置及安装文件。","Codex Relay");}
      }
    }
    public Dashboard(bool live):base("Codex Relay",660) {
      priority=new PriorityList(list,Scroller,Move);
      Deactivated+=(s,e)=>priority.Finish(false);
      Closed+=(s,e)=>priority.Finish(false);
      follow=Btn("",ToggleFollow,"Transparent");
      follow.Padding=new Thickness(0);
      close=(Button)Tools.Children[1];
      quit=Btn("退出 Relay",Quit,White,Ink,"exit");
      Tools.Children.Insert(0,Gap(quit,0,0,9,0));
      Tools.Children.Insert(0,Gap(follow,0,0,16,0));
      var direct=new StackPanel();
      direct.Children.Add(Pair(Txt("Codex 直连",15,Signal,true),
        Row(Txt("网关已关闭",12,"#C6D6E8"),Gap(IconButton("refresh","重新读取服务商和密钥状态",Scan,"#D4E0EF"),6))));
      direct.Children.Add(Gap(provider,0,4));
      direct.Children.Add(Gap(directNote,0,8));
      enable=Btn("接入 Relay",Enable,Mint,Teal,"auto");
      enable.HorizontalAlignment=HorizontalAlignment.Left;
      direct.Children.Add(Gap(enable,0,14));
      directCard=Box(direct,Ink,18,17,Ink);
      Body.Children.Add(directCard);
      var summary=new StackPanel();
      refresh=IconButton("refresh","刷新额度和密钥",()=>{Local.Signal(".refresh");updated.Text="正在刷新…";gaugeStamp=null;},"#D4E0EF");
      summary.Children.Add(Pair(Txt("ChatGPT 订阅",15,White,true),Row(updated,Gap(refresh,6))));
      gauges.ColumnDefinitions.Add(new ColumnDefinition());
      gauges.ColumnDefinitions.Add(new ColumnDefinition());
      summary.Children.Add(Gap(gauges,0,10,0,5));
      subscription=Box(summary,Ink,0,17,Ink);
      subscription.Padding=new Thickness(21,12,14,16);
      subscription.Background=directCard.Background=new LinearGradientBrush(Color.FromRgb(32,54,81),Color.FromRgb(15,29,51),18);
      Body.Children.Add(subscription);
      var routing=new StackPanel();
      routing.Children.Add(Pair(Txt("推理方式",16,Ink,true),status));
      routes.Children.Add(Btn("自动选择",()=>ChangeMode("auto")));
      routes.Children.Add(Btn("仅官方",()=>ChangeMode("official")));
      routes.Children.Add(Btn("固定站点",Choose));
      routing.Children.Add(Gap(Box(routes,Pale,4,11,Pale),0,13));
      routing.Children.Add(Gap(Pair(reserveSummary,Btn("预留与提醒",ChangeReserve,Pale,Ink,"gear")),0,9));
      routing.Children.Add(warning);
      routingCard=Box(routing);
      Body.Children.Add(Gap(routingCard,0,14));
      import=Btn("从 Codex 导入",Import,White,Ink,"import");
      var add=Btn("添加",()=>Edit(null),Teal,White,"plus");
      Body.Children.Add(Gap(Pair(Row(Txt("备用站点",16,Ink,true),Gap(Txt("拖动调整优先级",12,Gray),10,2)),Row(import,Gap(add,8))),1,20,1,11));
      Body.Children.Add(Box(list,White,0));
      bottom=Row(Symbol("time",Gray,15),Gap(recent,6));
      Body.Children.Add(Gap(bottom,2,14,1,6));
      if(live) {
        shutdown=Listen(".closePanel",()=>{if(OwnedWindows.Count==0)Close();});
        activate=Listen(".activate",()=>{WindowState=WindowState.Normal;Activate();});
        published=Listen(".published",()=>Refresh(false));
        timer.Tick+=(s,e)=>Refresh(false);
        Closing+=(s,e)=>{if(saving){closeAfterSave=true;e.Cancel=true;}};
        Closed+=(s,e)=>{timer.Stop();published.Dispose();activate.Dispose();shutdown.Dispose();};
        Loaded+=(s,e)=>{
          Refresh(true);timer.Start();
          if(!Direct && (!state.ready || state.quota==null || Local.Now-state.quota.updated>=60))Local.Signal(".refresh");
        };
      }
    }
    Notification Listen(string suffix,Action callback) {
      return new Notification(suffix,()=>Dispatcher.BeginInvoke(new Action(()=>{if(IsLoaded)callback();})));
    }
    protected override bool CancelGesture(){return priority!=null && priority.Finish(false);}
    bool Direct {get{return state==null || state.detached || state.external || state.login=="api" || state.login=="signedOut";}}
    void Quit() {
      if(Direct && !Local.Running()){Close();return;}
      if(MessageBox.Show(this,Local.ExitHelp(!cfg.alwaysOn),Title,MessageBoxButton.OKCancel,MessageBoxImage.Information)!=MessageBoxResult.OK)return;
      if(!Local.Signal(".pause"))Refresh(true);
    }
    async void Enable() {
      if(connecting || !Direct || Local.Running())return;
      if(MessageBox.Show(this,"启用后，本机网关将处理 Codex 的模型请求及认证头。按当前设置切换至备用站点时，该站将收到推理上下文并单独计费。\n\n"+
         (cfg.alwaysOn?"网关会常驻，并在登录 Windows 时恢复，直到手动退出。":"Relay 将跟随 Codex 启动和退出。等待启动时仅保留轻量助手。")+"\n只在已使用 ChatGPT 登录且默认服务商为 OpenAI 时接入。继续？",
         Title,MessageBoxButton.OKCancel,MessageBoxImage.Information)!=MessageBoxResult.OK)return;
      connecting=true;Body.IsEnabled=false;
      Render(cfg,state);
      try {
        using(var p=System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(
            System.IO.Path.Combine(Local.Root,"CodexRelay.exe"),"--connect"){UseShellExecute=false,WorkingDirectory=Local.Root,
            WindowStyle=System.Diagnostics.ProcessWindowStyle.Hidden})) {
          while(IsLoaded && !p.HasExited && Direct)await Task.Delay(150);
        }
      }catch {Warn("启动失败，请检查安装文件。");}
      finally {connecting=false;Body.IsEnabled=true;if(IsLoaded)Refresh(true);}
    }
    async void Scan() {
      if(scanning || !Direct || cfg==null)return;
      scanning=true;scanFailed=false;uiStamp=null;
      lastUser=File.GetLastWriteTimeUtc(Local.CodexConfig);
      try {catalog=await Task.Run(()=>Local.Scan(cfg.node,Local.Root));}
      catch {catalog=null;scanFailed=true;}
      finally {scanning=false;uiStamp=null;if(IsLoaded && Direct)Render(cfg,state);}
    }
    static string Clock(long seconds,string format) {
      if(seconds<=0)return "—";
      return DateTimeOffset.FromUnixTimeSeconds(seconds).ToLocalTime().ToString(format);
    }
    void Refresh(bool force) {
      try {
        var f=File.GetLastWriteTimeUtc(Local.Config);
        var r=File.GetLastWriteTimeUtc(Local.Status);
        if(force || f!=lastSettings) {
          var next=Local.Load();
          if(cfg==null || Local.Serialize(cfg.providers)!=Local.Serialize(next.providers)) {
            priority.Finish(false);uiStamp=null;
          }
          cfg=next;lastSettings=f;
        }
        bool running=Local.Running();
        if(force || r!=lastStatus || (!running && !Direct)) {
          state=!running || r.Year<2000?new State{detached=true}:Local.Read<State>(Local.Status);
          lastStatus=r;
        }
        if(Direct && (force || lastUser!=File.GetLastWriteTimeUtc(Local.CodexConfig)))Scan();
        if(!Direct)lastUser=DateTime.MinValue;
        Render(cfg,state);
      }catch {status.Text="正在同步本机服务…";}
    }
    public void Render(Settings settings,State snapshot,Discovery preview=null) {
      cfg=settings;state=snapshot??new State();
      if(preview!=null)catalog=preview;
      bool direct=Direct;
      directCard.Visibility=direct?Visibility.Visible:Visibility.Collapsed;
      subscription.Visibility=routingCard.Visibility=bottom.Visibility=direct?Visibility.Collapsed:Visibility.Visible;
      bool pending=direct && !connecting && Follow.Pending(Local.Root);
      follow.Visibility=!direct || pending?Visibility.Visible:Visibility.Collapsed;
      follow.ToolTip=direct?"关闭后取消下次自动接入。":"开启后随 Codex 启动和退出。关闭后网关常驻，登录 Windows 时恢复，直到手动退出。";
      close.ToolTip=direct?"关闭并退出 Relay":"关闭面板，保留托盘服务";
      quit.ToolTip=direct?"退出 Relay":"关闭网关并恢复 Codex 直连";
      if(direct) {
        bool draining=state.phase=="draining";
        provider.Text=connecting?"正在检查登录与模型入口…":draining?"等待当前请求完成":catalog==null?(scanFailed?"无法读取 Codex 配置":"正在读取默认服务商…"):
          "默认服务商   ·   "+(catalog.official?"OpenAI":String.IsNullOrEmpty(catalog.provider)?"其他服务商":catalog.provider);
        directNote.Text=draining?"已停止接收新请求。已发出的请求仍由原站点完成。":
          scanFailed?"请检查 config.toml。Relay 已保留所有站点设置。":
          catalog==null?"正在检查站点关联，不会读取订阅额度。":
          !catalog.official?"当前由 Codex 直接连接服务商。若希望在对话中切换站点，请在 Codex 选择 OpenAI 并使用 ChatGPT 登录，接入 Relay 后再开始对话。":
          catalog.custom?"Codex 已配置其他模型入口。Relay 会保留该入口。":
          pending && cfg.alwaysOn?"当前保持直连。下次通过 Windows 启动项恢复常驻网关。关闭「登录时接入」可取消。":
          pending?"当前保持直连。下次启动 Codex 时将自动接入 Relay。关闭「跟随 Codex」可取消，也可现在手动接入。":
          "使用 ChatGPT 登录后即可接入。三种模式共用同一个入口，建议在开始新对话前接入。";
        enable.Visibility=!draining && catalog!=null && catalog.official && !catalog.custom?Visibility.Visible:Visibility.Collapsed;
        enable.IsEnabled=!connecting && !scanning;
      }
      var paused=(state.paused??new Pause[0]).Where(p=>p.until>Local.Now).ToArray();
      if(!direct)RenderRouting(paused);
      RenderSites(direct,paused);
    }
    void RenderRouting(Pause[] paused) {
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
      var available=(state.usable??new string[0]).FirstOrDefault(id=>!paused.Any(p=>p.id==id));
      if(cfg.mode=="auto" && switched) {
        string reason=q.scoped?"当前模型受限":exhausted?"额度已用尽":"已到预留线";
        next=reason+(available!=null?" · 优先 "+available:paused.Length>0?" · 站点冷却中":
          cfg.strictReserve?" · 暂停推理":" · 无密钥，走官方");
      } else if(cfg.mode!="official" && cfg.mode!="auto" && state.usable!=null && !state.usable.Contains(cfg.mode)) {
        next="固定站点不可用 · 请检查密钥";
      }
      reserveSummary.Text="自动预留    5 小时 "+ShowReserve(cfg.fiveHourReserve)+"    ·    每周 "+ShowReserve(cfg.weekReserve);
      warning.Text=exhausted && !q.scoped?"官方额度已用尽。若客户端已禁止发送新消息，Relay 无法接收请求。":"";
      if(state.ready && state.login!="chatgpt")next="等待确认登录";
      if(state.unavailable) {
        next="等待配置恢复";
        warning.Text="暂时无法确认 Codex 入口，已暂停新请求。请检查 config.toml，保存后会自动重试。";
      }
      warning.Visibility=warning.Text!=""?Visibility.Visible:Visibility.Collapsed;
      routes.IsEnabled=state.CanSelect();
      ShowMode(requested??cfg.mode);
      if(routes.IsEnabled && (requested!=null || state.mode!=cfg.mode))next="正在切换…";
      string live=state.ready?next:state.phase=="sleep"?"待机 · 收到请求时唤醒":state.phase=="retry"?"重试连接中":"正在启动…";
      status.Text="●  "+live;status.Foreground=B(state.ready?Teal:Gray);
      var a=state.last;
      string msg=a==null?"":a.kind=="quota"?"额度已用尽":a.kind=="http"?"HTTP "+a.code:
        a.kind=="context"?"上下文无法转发":a.kind=="rejected"?"请求被拒绝 "+a.code:
        a.kind=="retry"?"上游断连，等待 Codex 重试":a.kind=="uncertain"?"送达状态未知，请核对站点记录":
        a.kind=="reserve"?"已保护预留额度":a.kind=="cooldown"?"站点冷却中":
        a.kind=="login"?"请使用 ChatGPT 登录":a.kind=="account"?"账号未确认":a.kind=="redirect"?"已阻止跳转":"连接异常";
      recent.Text=a==null?"等待首次推理":"最近推理    "+Clock(a.at,"HH:mm:ss")+"    "+(a.site=="official"?"官方":a.site)+"    "+msg;
    }
    void RenderSites(bool direct,Pause[] paused) {
      var controls=((StackPanel)import.Content).Children;
      ((TextBlock)controls[1]).Text=state.imports==0?"从 Codex 导入":"从 Codex 导入  ·  "+state.imports;
      string u=direct+"|"+cfg.alwaysOn+Local.Serialize(state.usable)+Local.Serialize(state.unlinked)+(cfg.mode=="auto" && paused.Length>0?Local.Serialize(paused):"");
      if(u==uiStamp || priority.Active)return;
      uiStamp=u;
      bool enabled=direct || !cfg.alwaysOn;
      var toggle=new Border{Background=B(enabled?Teal:"#BAC5D0"),Padding=new Thickness(3),
        Width=32,Height=19,CornerRadius=new CornerRadius(11)};
      toggle.Child=new Ellipse{Width=13,Height=13,Fill=B(White),HorizontalAlignment=enabled?HorizontalAlignment.Right:HorizontalAlignment.Left};
      follow.Content=Row(Txt(direct && cfg.alwaysOn?"登录时接入":"跟随 Codex",13,Gray,true),Gap(toggle,8));
      priority.Clear();
      for(int i=0;i<cfg.providers.Count;i++){
        Site p=cfg.providers[i];
        var name=Txt(p.id,15,Ink,true);
        name.MaxWidth=200;name.HorizontalAlignment=HorizontalAlignment.Left;
        var detail=Txt(new Uri(p.baseUrl).Authority,12,Gray);
        detail.MaxWidth=240;detail.ToolTip=p.baseUrl;detail.HorizontalAlignment=HorizontalAlignment.Left;
        var label=new StackPanel();
        label.Children.Add(name);label.Children.Add(Gap(detail,0,3));
        string source=Badge(p,direct);
        bool ok=source=="环境变量" || source=="配置文件" || source=="本机加密";
        var pause=cfg.mode=="auto" && ok?paused.FirstOrDefault(x=>x.id==p.id):null;
        var badge=pause!=null?Pill("冷却至 "+Clock(pause.until,"HH:mm:ss"),"#994900","#FFF1DF"):
          Pill(source,ok?Teal:p.disabled?Gray:Red,ok?Mint:p.disabled?Soft:"#FFF1E6");
        badge.ToolTip=pause!=null?"上次请求的模型和接口暂时不可用，到时按优先级重试。":
          source=="关联已变"?"地址或密钥来源已变化，请从 Codex 重新导入。":p.inline?"由 Codex 用户配置提供":p.envKey;
        var edit=IconButton("edit","编辑 "+p.id,()=>Edit(p));
        priority.Add(p.id,label,Row(Gap(badge,0,0,12),edit),cfg.providers.Count>1);
      }
      if(cfg.providers.Count==0) {
        list.Children.Add(Gap(Paragraph("还没有备用站点。导入 Codex 的服务商，或添加支持 Responses API 的 HTTPS 地址。"),20,19,20,19));
      }
    }
    string Badge(Site site,bool direct) {
      if(site.disabled)return "已停用";
      if(state.unavailable)return "等待配置";
      if(direct) {
        if(site.imported && catalog==null)return scanFailed?"检查配置":"读取中";
        if(site.imported && !catalog.sites.Any(site.Matches))return "关联已变";
        return site.Source();
      }
      if(state.unlinked!=null && state.unlinked.Contains(site.id))return "关联已变";
      return state.usable==null?"读取中":site.Source(Usable(site));
    }
    bool Usable(Site s) {
      return !s.disabled && state.usable!=null && state.usable.Contains(s.id);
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
    void ShowMode(string mode) {
      if(shownMode==mode)return;
      shownMode=mode;
      StyleMode(0,"自动选择","auto",mode=="auto");
      StyleMode(1,"仅官方","shield",mode=="official");
      StyleMode(2,"固定站点  ▾","pin",mode!="auto" && mode!="official");
    }
    void StyleMode(int index,string label,string icon,bool selected) {
      var button=(Button)routes.Children[index];
      if(button.Tag!=null && (bool)button.Tag==selected)return;
      button.Tag=selected;
      button.Height=36;
      button.Background=B(selected?White:"Transparent");
      button.BorderThickness=new Thickness(selected?1:0);
      var color=selected?Teal:Gray;
      button.Content=Row(Gap(Symbol(icon,color),0,0,6),Txt(label,13,color,true));
    }
    void Save(Action<Settings> edit) {
      try {Local.Change(edit,Direct);Refresh(true);}
      catch {Warn("设置未保存。请核对站点地址、名称及文件权限。");}
    }
    void ToggleFollow(){
      if(Direct) {
        try {Follow.Disable(Local.Root);Refresh(true);}
        catch {Warn("无法取消自动启动，请稍后重试。");}
      } else Save(c=>c.alwaysOn=!c.alwaysOn);
    }
    static string ShowReserve(int value){return value==0?"关闭":value+"%";}
    void ChangeReserve() {
      var dialog=new ReserveDialog(cfg);
      Modal(this,dialog);
      if(dialog.DialogResult!=true)return;
      Save(c=>{c.fiveHourReserve=dialog.FiveHour;c.weekReserve=dialog.Week;c.strictReserve=dialog.Strict;c.quotaAlerts=dialog.Alerts;});
      Local.Signal(".refresh");
    }
    // This single writer serializes clicks. While a save is pending, replace
    // the queued choice rather than racing two independent checks or writes.
    async void ChangeMode(string id) {
      if(!routes.IsEnabled || id==requested || (requested==null && id==cfg.mode && id==state.mode))return;
      requested=id;
      ShowMode(id);
      status.Text="●  正在切换…";
      if(saving)return;
      saving=true;
      while(requested!=null) {
        string target=requested;
        try {
          await Task.Run(()=>Local.SelectMode(target));
          if(requested==target)requested=null;
        } catch(Exception e) {
          if(requested!=target)continue;
          requested=null;
          Local.Signal(".refresh");
          Warn(e is IOException?e.Message:"无法保存设置，请检查 Relay 是否在运行。");
        }
      }
      saving=false;
      if(closeAfterSave){Close();return;}
      Refresh(true);
    }
    void Choose() {
      var menu=new ContextMenu{Placement=PlacementMode.Bottom,PlacementTarget=routes.Children[2],MinWidth=182,FontFamily=Sans,FontSize=14};
      foreach(var p in cfg.providers) {
        var item=new MenuItem{Header=p.id,IsChecked=(requested??cfg.mode)==p.id,IsEnabled=Usable(p)};
        item.Click+=(s,e)=>ChangeMode(p.id);
        menu.Items.Add(item);
      }
      if(menu.Items.Count==0){Import();return;}
      menu.IsOpen=true;
    }
    void Move(int from,int to){
      var ids=cfg.providers.Select(p=>p.id).ToArray();
      Save(c=>PriorityList.Reorder(c.providers,ids,from,to));
    }
    void Edit(Site site) {
      var editor=new Editor(site,cfg.providers,site!=null && site.id==cfg.mode);
      Modal(this,editor);
      if(editor.DialogResult!=true)return;
      Save(c=>{
        int i=site==null?-1:c.providers.FindIndex(x=>x.id==site.id);
        if(i>=0 && editor.Result==null)c.providers.RemoveAt(i);
        else if(i>=0)c.providers[i]=editor.Result;
        else if(editor.Result!=null)c.providers.Add(editor.Result);
      });
    }
    async void Import() {
      if(!import.IsEnabled)return;
      import.IsEnabled=false;
      try {
        var data=await Task.Run(()=>Local.Scan(cfg.node,Local.Root));
        if(!IsVisible)return;
        var dialog=new ImportDialog(data,cfg.providers);
        Modal(this,dialog);
        if(dialog.DialogResult!=true)return;
        Save(c=>ImportDialog.Apply(c.providers,dialog.Selected));
      }catch {if(IsVisible)Warn("无法读取 Codex 用户配置。请检查 config.toml 的格式。");}
      finally {import.IsEnabled=true;}
    }
  }
}
