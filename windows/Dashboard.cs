using System;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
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
    readonly TextBlock updated=Txt("",12,"#C2D5DF"),status=Txt("",12,Teal,true),recent=Txt("",12,Gray);
    readonly TextBlock count=Txt("",12,Gray,true);
    readonly Button follow,enable,quit,close,pin,refresh;
    readonly TextBlock refreshLabel=Txt("刷新",13,"#B5F8E9",true);
    readonly RotateTransform spin=new RotateTransform();
    readonly Viewbox success=Symbol("check",Signal,15);
    bool refreshing;
    int previousCheck;
    long requestDeadline;
    readonly Popup picker=new Popup{AllowsTransparency=true,StaysOpen=true,Placement=PlacementMode.Bottom,VerticalOffset=5};
    readonly StackPanel choices=new StackPanel();
    readonly RotateTransform chevron=new RotateTransform();
    readonly Border subscription,routingCard,directCard;
    readonly Border indicator;
    readonly DockPanel bottom=new DockPanel{VerticalAlignment=VerticalAlignment.Center};
    readonly StackPanel updateLink=Row();
    readonly UpdateSchedule updateSchedule=new UpdateSchedule();
    readonly TextBlock provider=Txt("",19,White,true),directNote=Paragraph("","#C6D6E8");
    Discovery catalog;
    DateTime lastUser;
    bool scanning,scanFailed,connecting;
    readonly TextBlock reserveSummary=Txt("",13,Gray);
    readonly TextBlock warning=Paragraph("",Red);
    readonly TextBlock routingTitle=Txt("推理方式",16,Ink,true);
    readonly TextBlock modelNote=Paragraph("在对话中指定的模型优先于面板设置。",Teal);
    readonly TextBlock officialLabel=Txt("官方模型",13,"#B5F8E9",true);
    readonly DispatcherTimer timer=new DispatcherTimer{Interval=TimeSpan.FromSeconds(3)};
    readonly Button import;
    DateTime lastSettings,lastStatus;
    readonly Period[] displayed=new Period[2];
    string uiStamp,requested,shownMode;
    bool saving,closeAfterSave,leaving;
    readonly bool cachePanel;
    readonly DispatcherTimer idle=new DispatcherTimer();
    readonly Notification published,activate,shutdown,checkUpdates;
    public static void Open(bool warm=false,bool updates=false) {
      bool created;
      // Keep an early click pending while the first WPF window initializes.
      using(var wake=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".activate"))
      using(var check=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".updates"))
      using(var mutex=new Mutex(true,Local.Scope+".panel",out created)) {
        if(!created){if(!warm)(updates?check:wake).Set();return;}
        var app=new Application{ShutdownMode=ShutdownMode.OnMainWindowClose};
        try {
          var panel=new Dashboard(true,true);
          app.MainWindow=panel;
          if(warm)panel.Prepare();
          else panel.Present();
          if(updates)panel.Dispatcher.BeginInvoke(new Action(panel.ShowUpdates));
          app.Run();
        } catch {if(!warm)MessageBox.Show("无法加载面板，请检查配置及安装文件。","Codex Relay");}
      }
    }
    internal void Prepare() {
      new WindowInteropHelper(this).EnsureHandle();
      Refresh(false);
      ((FrameworkElement)Content).Measure(new Size(Width,MaxHeight));
      WaitHidden(15);
    }
    void WaitHidden(int seconds) {
      timer.Stop();
      idle.Interval=TimeSpan.FromSeconds(seconds);
      idle.Start();
    }
    internal void Present() {
      if(leaving)return;
      idle.Stop();
      if(OwnedWindows.Count>0){BringForward(OwnedWindows[0]);return;}
      bool active=IsActive;
      if(!IsVisible) {
        Refresh(false);
        Show();
        timer.Start();
      }
      BringForward(this);
      // Activated covers a normal focus change. Explorer may retain focus,
      // or a tray click may target the already active panel.
      if(active || !IsActive)ViewQuota();
    }
    void ViewQuota() {
      if(!leaving && !Direct && state.ready && !state.unavailable && OwnedWindows.Count==0)
        Local.Signal(".viewQuota");
    }
    static void BringForward(Window window) {
      if(window.WindowState==WindowState.Minimized)window.WindowState=WindowState.Normal;
      var handle=new WindowInteropHelper(window).Handle;
      // An unplugged display can leave a cached panel outside the desktop.
      if(MonitorFromWindow(handle,0)==IntPtr.Zero) {
        Rect work=SystemParameters.WorkArea;
        window.Left=work.Left+Math.Max(0,(work.Width-window.ActualWidth)/2);
        window.Top=work.Top+Math.Max(0,(work.Height-window.ActualHeight)/2);
      }
      if(window.ShowActivated && !window.Activate() && !window.Topmost) {
        // Explorer can retain keyboard focus after a tray click. Raise the
        // requested window without leaving it pinned over other programs.
        window.Topmost=true;
        window.Topmost=false;
      }
    }
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern IntPtr MonitorFromWindow(IntPtr window,uint flags);
    void ExitPanel(){
      if(OwnedWindows.Count!=0)return;
      leaving=true;Close();
    }
    public Dashboard(bool live,bool cache=false):base("Codex Relay",660) {
      cachePanel=cache;
      priority=new PriorityList(list,Scroller,Move);
      Deactivated+=(s,e)=>{DismissPicker();priority.Finish(false);};
      Closed+=(s,e)=>{DismissPicker();priority.Finish(false);};
      follow=Btn("",ToggleFollow,"Transparent");
      follow.Padding=new Thickness(0);
      close=(Button)Tools.Children[1];
      quit=Btn("退出 Relay",Quit,"Transparent",Ink,"exit");
      Tools.Children.Insert(0,Gap(quit,0,0,4,0));
      Tools.Children.Insert(0,Gap(new Border{Width=1,Height=16,Background=B("#CDD7E1")},0,0,4));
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
      var arrow=Symbol("refresh","#B5F8E9",16);
      arrow.RenderTransformOrigin=new Point(.5,.5);
      arrow.RenderTransform=spin;
      refresh=Btn("",RequestRefresh,"#1657E5C1");
      refresh.Content=Row(arrow,Gap(refreshLabel,5));
      refresh.Width=76;
      ToolTipService.SetShowOnDisabled(refresh,true);
      var models=Btn("官方模型",()=>EditModels(null),"#1657E5C1");
      models.Content=Row(Symbol("models","#B5F8E9",16),Gap(officialLabel,5));
      models.ToolTip="选择在 Codex 中显示的官方模型";
      foreach(var button in new[]{refresh,models}) {
        button.Height=30;
        button.BorderBrush=B("#4557E5C1");button.BorderThickness=new Thickness(1);
        button.Padding=button==refresh?new Thickness(0):new Thickness(8,0,8,0);
      }
      var heading=Row(Symbol("pulse",Signal,20),Gap(Txt("ChatGPT 订阅额度",15,White,true),8));
      var details=new DockPanel();
      details.Children.Add(Gap(heading,0,0,10));
      var buttons=Row(Gap(refresh,10),Gap(models,8));
      DockPanel.SetDock(buttons,Dock.Right);
      details.Children.Add(buttons);
      var timing=Pair(updated,Gap(success,4));
      timing.HorizontalAlignment=HorizontalAlignment.Right;
      details.Children.Add(timing);
      summary.Children.Add(details);
      gauges.ColumnDefinitions.Add(new ColumnDefinition());
      gauges.ColumnDefinitions.Add(new ColumnDefinition());
      summary.Children.Add(Gap(gauges,0,3,8,0));
      subscription=Box(summary,Ink,0,17,Ink);
      subscription.Padding=new Thickness(22,10,14,18);
      subscription.Background=directCard.Background=QuotaBackdrop();
      Body.Children.Add(subscription);
      var routing=new StackPanel();
      status.MaxWidth=348;
      indicator=Box(status,"#E9F8F4",0,12,"#E9F8F4");
      indicator.Padding=new Thickness(10,4,10,4);
      routing.Children.Add(Pair(routingTitle,indicator));
      routes.Children.Add(Btn("自动选择",()=>ChangeMode("auto")));
      routes.Children.Add(Btn("仅官方",()=>ChangeMode("official")));
      pin=Btn("固定站点",Choose);
      ToolTipService.SetShowOnDisabled(pin,true);
      routes.Children.Add(pin);
      SetupPicker();
      routing.Children.Add(Gap(Box(routes,"#EFF3F7",4,11,"#EFF3F7"),0,12));
      var reserve=Btn("推理设置",ChangeInference,"Transparent",Teal,"gear");
      reserve.ToolTip="预留额度、通知、官方 WebSocket 和 Codex IM";
      reserve.Padding=new Thickness(6,0,6,0);
      routing.Children.Add(Gap(Pair(reserveSummary,reserve),2,7));
      routing.Children.Add(Gap(modelNote,2,0,0,4));
      routing.Children.Add(warning);
      routingCard=Box(routing);
      routingCard.Padding=new Thickness(17,15,17,9);
      Body.Children.Add(Gap(routingCard,0,12));
      import=Btn("从 Codex 导入",Import,White,Ink,"import");
      var add=Btn("添加",()=>Edit(null),Teal,White,"plus");
      var total=Box(count,"#E4EAF1",0,7,"#E4EAF1");
      total.Padding=new Thickness(7,2,7,2);
      Body.Children.Add(Gap(Pair(Row(Txt("备用站点",16,Ink,true),Gap(total,9,1)),Row(import,Gap(add,8))),1,17,1,10));
      Body.Children.Add(Box(list,White,0));
      bottom.Children.Add(Symbol("time",Gray,15));
      bottom.Children.Add(Gap(recent,6));
      UpdateLink(null);
      Body.Children.Add(Gap(Pair(bottom,updateLink),2,8,0,0));
      if(live) {
        Activated+=(s,e)=>ViewQuota();
        refresh.IsVisibleChanged+=(s,e)=>AnimateRefresh();
        StateChanged+=(s,e)=>AnimateRefresh();
        shutdown=Listen(".closePanel",ExitPanel);
        activate=Listen(".activate",Present);
        checkUpdates=Listen(".updates",ShowUpdates);
        published=Listen(".published",()=>{if(IsVisible)Refresh(false);else if(!Local.Running())ExitPanel();});
        timer.Tick+=(s,e)=>{
          Refresh(false);
          if(Direct && cfg!=null && !Local.Running())updateSchedule.Tick(cfg.checkUpdates,UpdateLink);
        };
        idle.Tick+=(s,e)=>ExitPanel();
        Closing+=(s,e)=>{
          if(saving){closeAfterSave=true;e.Cancel=true;return;}
          if(!leaving && cachePanel && !Direct && IsVisible && Local.Running()) {
            e.Cancel=true;
            Hide();
            WaitHidden(60);
          }
        };
        Closed+=(s,e)=>{idle.Stop();timer.Stop();published.Dispose();activate.Dispose();shutdown.Dispose();checkUpdates.Dispose();};
        Loaded+=(s,e)=>{
          Updates.Cleanup();
          if(cfg==null || Direct)Refresh(true);
          timer.Start();
        };
      }
    }
    void UpdateLink(string version) {
      bool available=version!=null;
      var button=Btn(available?"更新至 "+version:"检查更新",ShowUpdates,available?Mint:"Transparent",available?Teal:Gray,"update");
      button.ToolTip="检查 Codex Relay 新版本";
      button.Height=29;button.Padding=new Thickness(9,0,9,0);
      updateLink.Children.Clear();
      updateLink.Children.Add(button);
    }
    void ShowUpdates() {
      Present();
      if(leaving || cfg==null || OwnedWindows.Count!=0)return;
      var dialog=new UpdateDialog(cfg);
      Modal(this,dialog);
      if(dialog.HandedOff)ExitPanel();
      else Refresh(true);
    }
    Notification Listen(string suffix,Action callback) {
      return new Notification(suffix,()=>Dispatcher.BeginInvoke(callback));
    }
    protected override bool CancelGesture(){
      if(picker.IsOpen){DismissPicker();pin.Focus();return true;}
      return priority!=null && priority.Finish(false);
    }
    bool Direct {get{return state==null || state.detached || state.external || state.login=="api" || state.login=="signedOut";}}
    void Quit() {
      if(Direct) {
        // Closing the window keeps follow. Explicit exit skips this desktop.
        try {
          if(Follow.Pending(Local.Root) && !cfg.alwaysOn)Follow.Arm(true);
          Close();
        }catch {Warn("无法更新跟随设置，请检查安装目录。");}
        return;
      }
      if(MessageBox.Show(this,Local.ExitHelp(!cfg.alwaysOn),Title,MessageBoxButton.OKCancel,MessageBoxImage.Information)==MessageBoxResult.OK &&
         !Local.Signal(".pause"))Refresh(true);
    }
    async void Enable() {
      if(connecting || !Direct || scanning || catalog==null || catalog.custom || Local.Running())return;
      bool waiting=Follow.Pending(Local.Root) && !Follow.Paused();
      if(!catalog.official || (!cfg.alwaysOn && (waiting || Follow.Desktop()==0))) {
        if(cfg.alwaysOn)return;
        try {Follow.Arm(false);Refresh(true);}
        catch {Warn("无法开启跟随，请检查安装文件。");}
        return;
      }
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
    DateTime lastUpdate;
    void Refresh(bool force) {
      try {
        var f=File.GetLastWriteTimeUtc(Local.Config);
        var r=File.GetLastWriteTimeUtc(Local.Status);
        var stamp=File.GetLastWriteTimeUtc(Updates.Cache);
        if(stamp!=lastUpdate) {
          lastUpdate=stamp;
          UpdateLink(Updates.Hint().Available());
        }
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
        if(IsVisible && Direct && (force || lastUser!=File.GetLastWriteTimeUtc(Local.CodexConfig)))Scan();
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
      follow.ToolTip=direct?"关闭后取消自动接入并停止启动助手。":"开启后，Codex 退出时释放端口，只保留启动助手。\n关闭后网关常驻，直到手动退出。";
      close.ToolTip=pending?"关闭面板，保留自动接入":direct?"关闭面板":"关闭面板，保留托盘服务";
      quit.ToolTip=pending && !cfg.alwaysOn?"暂停跟随，直到下次启动 Codex":direct?"退出 Relay":"关闭网关并恢复 Codex 直连";
      if(direct) {
        requestDeadline=0;
        bool draining=state.phase=="draining";
        bool pausedHere=pending && !cfg.alwaysOn && Follow.Paused();
        bool wait=pending && !cfg.alwaysOn && !pausedHere;
        bool native=catalog!=null && !catalog.official;
        bool canFollow=native && !cfg.alwaysOn && !wait;
        const string disclosure="网关会处理模型请求和认证头。使用备用站点时，该站将收到推理上下文并单独计费。";
        provider.Text=connecting?"正在检查登录与模型入口…":draining?"等待当前请求完成":catalog==null?(scanFailed?"无法读取 Codex 配置":"正在读取默认服务商…"):
          "默认服务商   ·   "+(catalog.official?"OpenAI":String.IsNullOrEmpty(catalog.provider)?"其他服务商":catalog.provider);
        directNote.Text=draining?"已停止接收新请求。已发出的请求仍由原站点完成。":
          scanFailed?"请检查 config.toml。Relay 已保留所有站点设置。":
          catalog==null?"正在检查站点关联，不会读取订阅额度。":
          catalog.custom?"Codex 已配置其他模型入口。Relay 会保留该入口。":
          native && wait?"当前由 Codex 直连。切回 OpenAI 并使用 ChatGPT 登录后，Relay 会自动接入。关闭面板不影响跟随。":
          canFollow?(pausedHere?"本次跟随已暂停。":"当前由 Codex 直连。")+"开启跟随后，切回 OpenAI 并使用 ChatGPT 登录时将自动接入。"+disclosure:
          native?"当前由 Codex 直连。请先选择 OpenAI 并使用 ChatGPT 登录，再接入常驻网关。":
          pending && cfg.alwaysOn?"当前保持直连。下次通过 Windows 启动项恢复常驻网关。关闭「登录时接入」可取消。":
          pausedHere?"已暂停至下次启动 Codex。也可以现在接入，恢复跟随。":
          wait?"启动助手正在等待 Codex。使用 ChatGPT 登录后将自动接入，关闭面板不影响跟随。":
          (cfg.alwaysOn?"接入后网关将常驻，直到手动退出。":"使用 ChatGPT 登录后即可接入，随后将跟随 Codex 启停。")+disclosure;
        string label=canFollow?(pausedHere?"恢复跟随":"开启跟随"):wait?"重新检查":"接入 Relay";
        ((TextBlock)((StackPanel)enable.Content).Children[1]).Text=label;
        System.Windows.Automation.AutomationProperties.SetName(enable,label);
        enable.Visibility=!draining && catalog!=null && !catalog.custom && (!native || canFollow)?Visibility.Visible:Visibility.Collapsed;
        enable.IsEnabled=!connecting && !scanning;
      }
      var paused=(state.paused??new Pause[0]).Where(p=>p.until>Local.Now).ToArray();
      if(!direct)RenderRouting(paused);
      else DismissPicker();
      RenderSites(direct,paused);
    }
    int CheckId {get{return state.quotaCheck==null?0:state.quotaCheck.id;}}
    void RequestRefresh() {
      if(!refresh.IsEnabled || Direct)return;
      previousCheck=CheckId;
      // Cover the brief gap before the worker acknowledges this click.
      // Neither a config publish nor a new timestamp is an acknowledgement.
      requestDeadline=Local.Now+(Local.Signal(".refresh")?5:0);
      RenderRefresh();
    }
    void AnimateRefresh() {
      bool run=refreshing && refresh.IsVisible && WindowState!=WindowState.Minimized && SystemParameters.ClientAreaAnimation;
      if(run==spin.HasAnimatedProperties)return;
      DoubleAnimation animation=null;
      if(run) {
        animation=new DoubleAnimation(0,360,TimeSpan.FromSeconds(1)){RepeatBehavior=RepeatBehavior.Forever};
        Timeline.SetDesiredFrameRate(animation,24);
      }
      spin.BeginAnimation(RotateTransform.AngleProperty,animation);
    }
    void RenderRefresh() {
      long now=Local.Now,read=state.quota==null?0:state.quota.updated;
      bool ready=state.ready && !state.unavailable;
      if(!ready || CheckId!=previousCheck)requestDeadline=0;
      var check=requestDeadline==0?state.QuotaStatus(now):now<requestDeadline?RefreshStatus.Reading:RefreshStatus.Failed;
      refreshing=check==RefreshStatus.Reading;
      bool failed=check==RefreshStatus.Failed,done=check==RefreshStatus.Updated;
      string time=Clock(read,"HH:mm:ss");
      updated.Text=failed?"刷新失败"+(read>0?" · "+time:""):
        done?"已更新 "+time:read==0?(refreshing?"":"等待读取额度"):
        (refreshing || now-read>=180?"上次读取 ":"更新于 ")+time;
      updated.ToolTip=failed && read>0?"刷新失败，上次更新于 "+time:updated.Text;
      updated.Foreground=B(failed?Amber:done?Signal:"#C2D5DF");
      success.Visibility=done?Visibility.Visible:Visibility.Collapsed;
      refresh.IsEnabled=ready && !refreshing;
      refreshLabel.Text=refreshing?"刷新中":failed?"重试":"刷新";
      string tip=!ready?"等待网关就绪":refreshing?"正在读取 ChatGPT 订阅额度":failed?
        "未能读取订阅额度，请检查登录和网络后重试。":"刷新订阅额度与密钥";
      refresh.ToolTip=tip;
      System.Windows.Automation.AutomationProperties.SetName(refresh,tip);
      AnimateRefresh();
    }
    void RenderRouting(Pause[] paused) {
      var q=state.quota;
      bool custom=cfg.HasModels();
      officialLabel.Text=cfg.officialModels.Length==0?"官方模型":"官方模型 · "+cfg.officialModels.Length;
      routingTitle.Text=custom?"普通模型的推理方式":"推理方式";
      modelNote.Visibility=custom?Visibility.Visible:Visibility.Collapsed;
      RenderRefresh();
      for(int i=0;i<2;i++){
        var w=q==null || q.windows==null?null:q.windows.FirstOrDefault(p=>p.mins==(i==0?300:10080));
        if(w!=null && w.reset>0 && w.reset<=Local.Now)w=null;
        var old=displayed[i];
        if(gauges.Children.Count>i) {
          if(w==old || (w!=null && old!=null && w.used==old.used && w.reset==old.reset))continue;
          gauges.Children.RemoveAt(i);
        }
        displayed[i]=w;
        var block=Gauge(w,i==0?"5 小时剩余":"每周剩余",i==0?Signal:Amber);
        Gap(block,i==0?0:17,0,i==0?17:0);
        Grid.SetColumn(block,i);gauges.Children.Insert(i,block);
      }
      string next=cfg.mode=="auto"?"自动 · 官方优先":cfg.mode=="official"?"仅使用官方":"已固定 "+cfg.mode;
      bool switched=q!=null && q.until>Local.Now && !String.IsNullOrEmpty(q.reason);
      bool exhausted=switched && q.reason=="exhausted";
      bool issue=state.unavailable;
      if(cfg.mode=="auto") {
        var sites=state.AutoSites(cfg);
        var first=sites.FirstOrDefault();
        if(q!=null && q.pending && (cfg.strictReserve || first!=null))next="等待确认额度";
        else if(switched) {
          issue|=first==null;
          string reason=q.scoped?"当前模型受限":exhausted?"额度已用尽":"已到预留线";
          var ready=sites.FirstOrDefault(id=>!paused.Any(p=>p.id==id));
          next=reason+(ready!=null?" · 优先 "+ready:first!=null?" · 重试 "+first:
            cfg.strictReserve?" · 无站点可切换，暂停推理":" · 无站点可切换，走官方");
        } else if(first==null && state.usable!=null && state.usable.Length>0)next="自动 · 无站点可切换";
      } else if(cfg.mode!="official" && state.usable!=null && !state.usable.Contains(cfg.mode)) {
        issue=true;
        next="固定站点不可用 · 请检查密钥";
      }
      reserveSummary.Text="自动预留    5 小时 "+ShowReserve(cfg.fiveHourReserve)+"    ·    每周 "+ShowReserve(cfg.weekReserve)+
        (cfg.codexIm?"    ·    含 Codex IM":"");
      warning.Text=exhausted && !q.scoped?"官方额度已用尽。若客户端已禁止发送新消息，Relay 无法接收请求。":"";
      if(state.ready && state.login!="chatgpt")next="等待确认登录";
      if(state.unavailable) {
        next="等待配置恢复";
        warning.Text="暂时无法确认 Codex 入口，已暂停推理。请检查 config.toml，保存后会自动复查。";
      }
      warning.Visibility=warning.Text!=""?Visibility.Visible:Visibility.Collapsed;
      routes.IsEnabled=state.CanSelect();
      ShowMode(requested??cfg.mode);
      if(!routes.IsEnabled)DismissPicker();
      string live=state.ready?next:state.phase=="retry"?"重试连接中":"正在启动…";
      bool pending=routes.IsEnabled && state.ready && (requested!=null || state.mode!=cfg.mode);
      // Keep the last acknowledgement for a fast switch. A stalled worker
      // must not leave a misleading success badge on the next timer tick.
      if(!pending || status.Text=="" || DateTime.UtcNow>=ackDeadline) {
        if(pending)live="等待切换确认";
        bool ready=state.ready && !pending && routes.IsEnabled;
        status.Text="●  "+live;status.ToolTip=live;
        bool fallback=ready && cfg.mode=="auto" && switched;
        status.Foreground=B(issue?Red:fallback?"#935109":ready?Teal:Gray);
        indicator.Background=B(issue?"#FFF1E6":fallback?"#FFF1DF":ready?"#E9F8F4":Pale);
      }
      var a=state.last;
      string msg=a==null?"":a.kind=="quota"?"额度已用尽":a.kind=="http"?"HTTP "+a.code:
        a.kind=="ws"?"WebSocket":a.kind=="wsError"?"WebSocket 请求失败":
        a.kind=="compact"?"压缩结果无效，请检查站点压缩设置":
        a.kind=="compactUnsupported"?"本站不支持该模型的独立压缩，请更换压缩方式":
        a.kind=="handoffUnavailable"?"没有可接手的渠道，请检查预留额度和备用站点":
        a.kind=="history"?"历史条目不可用，请切回原渠道":
        a.kind=="encrypted"?"无法读取加密历史，请切回原渠道":
        a.kind=="context"?"无法自动换站，请手动选择原站":a.kind=="rejected"?"请求被拒绝 "+a.code:
        a.kind=="model"?"指定模型不可用，请检查配置或切换模型":
        a.kind=="unsupported"?"无法识别请求，未转发":a.kind=="reserve"?"已保护预留额度":
        a.kind=="connection"?"上游连接中断":a.kind=="pending"?"等待额度确认，未转发":
        a.kind=="login"?"请使用 ChatGPT 登录":a.kind=="account"?"账号未确认":a.kind=="redirect"?"已阻止跳转":"连接异常";
      string route=a==null?"":a.route=="auto"?"自动选择":a.route=="model"?"对话指定":
        a.route=="compact"?"委托压缩":a.route=="handoff"?"压缩后自动":
        a.route=="fixed"?"固定站点":a.route=="official"?"仅官方":"";
      recent.Text=a==null?"等待首次推理":"最近推理    "+Clock(a.at,"HH:mm:ss")+"    "+
        (a.site=="official"?"官方":a.site=="local"?"本机":a.site)+"    "+msg+(route==""?"":"  ·  "+route);
      recent.ToolTip=recent.Text+"\n显示所有对话（含子任务）中最近一次推理。";
    }
    void RenderSites(bool direct,Pause[] paused) {
      var controls=((StackPanel)import.Content).Children;
      ((TextBlock)controls[1]).Text=state.imports==0?"从 Codex 导入":"从 Codex 导入  ·  "+state.imports;
      string u=direct+"|"+cfg.alwaysOn+"|"+state.unavailable+Local.Serialize(state.usable)+Local.Serialize(state.unlinked)+(cfg.mode=="auto" && paused.Length>0?Local.Serialize(paused):"");
      if(u==uiStamp || priority.Active)return;
      ResetPicker();
      count.Text=cfg.providers.Count.ToString();
      pin.IsEnabled=cfg.providers.Count!=0;
      if(cfg.providers.Count==0)pin.ToolTip="请先添加或导入站点";
      else if(cfg.mode=="auto" || cfg.mode=="official")pin.ToolTip="选择固定使用的站点";
      uiStamp=u;
      bool enabled=direct || !cfg.alwaysOn;
      var toggle=new Border{Background=B(enabled?Teal:"#BAC5D0"),Padding=new Thickness(3),
        Width=32,Height=19,CornerRadius=new CornerRadius(11)};
      toggle.Child=new Ellipse{Width=13,Height=13,Fill=B(White),HorizontalAlignment=enabled?HorizontalAlignment.Right:HorizontalAlignment.Left};
      string label=direct && cfg.alwaysOn?"登录时接入":"跟随 Codex";
      follow.Content=Row(Txt(label,13,Gray,true),Gap(toggle,8));
      System.Windows.Automation.AutomationProperties.SetName(follow,label+(enabled?"，已开启":"，已关闭"));
      priority.Clear();
      for(int i=0;i<cfg.providers.Count;i++){
        Site p=cfg.providers[i];
        string source=Badge(p,direct);
        bool ok=source=="环境变量" || source=="配置文件" || source=="本机加密";
        var pause=cfg.mode=="auto" && ok && !p.excludeFromAuto?paused.FirstOrDefault(x=>x.id==p.id):null;
        var badge=pause!=null?Pill("冷却至 "+Clock(pause.until,"HH:mm:ss"),"#994900","#FFF1DF"):
          Pill(source,ok?Teal:p.disabled?Gray:Red,ok?Mint:p.disabled?Soft:"#FFF1E6");
        badge.ToolTip=pause!=null?"当前模型或接口暂时不可用。若所有候选站点均在冷却，将按优先级重试。":
          source=="关联已变"?"地址或密钥来源已变化，请从 Codex 重新导入。":p.inline?"由 Codex 用户配置提供":p.envKey;
        var edit=IconButton("edit","编辑 "+p.id,()=>Edit(p));
        edit.ToolTip="编辑站点、WebSocket 和上下文压缩设置";
        var models=Btn(p.models.Length==0?"模型":"模型 · "+p.models.Length,()=>EditModels(p),
          "Transparent",p.models.Length>0 && ok?Teal:Gray,"models");
        models.Width=88;
        models.Padding=new Thickness(0);
        models.ToolTip="选择在 Codex 中显示的站点模型";
        System.Windows.Automation.AutomationProperties.SetName(models,"配置 "+p.id+" 的模型，已选 "+p.models.Length+" 个");
        var actions=Row(Gap(badge,0,0,4),models,edit);
        if(p.excludeFromAuto && !p.disabled) {
          var manual=Pill("仅手动","#365DAB","#E7EEFC");
          manual.ToolTip="不参与自动选择。可固定此站点或选择该站模型。";
          actions.Children.Insert(0,Gap(manual,0,0,6));
        }
        priority.Add(p.id,SiteLabel(p,false),actions,cfg.providers.Count>1);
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
    static DockPanel SiteLabel(Site site,bool compact) {
      string initial=site.id[0].ToString().ToUpperInvariant();
      int n=initial[0]%3;
      string bg=site.disabled?Pale:n==0?"#E5F6F2":n==1?"#E7EEFC":"#F1ECFC";
      string fg=site.disabled?Gray:n==0?Teal:n==1?"#365DAB":"#7055A4";
      var letter=Txt(initial,16,fg,true);
      letter.TextAlignment=TextAlignment.Center;
      var tile=Box(letter,bg,0,10,bg);
      tile.Width=tile.Height=compact?30:34;
      var name=Txt(site.id,compact?13:15,site.disabled?Gray:Ink,true);
      var label=new StackPanel{VerticalAlignment=VerticalAlignment.Center};
      label.Children.Add(name);
      label.Children.Add(Gap(Txt(new Uri(site.baseUrl).Authority,compact?11:12,Gray),0,compact?1:3));
      var row=new DockPanel{ToolTip=site.id+"  ·  "+site.baseUrl};
      row.Children.Add(Gap(tile,0,0,compact?9:11));
      row.Children.Add(label);
      return row;
    }
    static Brush QuotaBackdrop() {
      var tile=new DrawingGroup();
      var bounds=new Rect(0,0,616,150);
      tile.ClipGeometry=new RectangleGeometry(bounds);
      using(var dc=tile.Open()) {
        dc.DrawRectangle(new LinearGradientBrush(Color.FromRgb(20,36,62),Color.FromRgb(22,67,79),14),null,bounds);
        var pen=new Pen(B("#135FF3D5"),.8);
        for(int i=0;i<14;i++) {
          var wave=new StreamGeometry();
          using(var g=wave.Open()) {
            g.BeginFigure(new Point(175+i*12,170),false,false);
            g.BezierTo(new Point(385,40+i*11),new Point(480,220-i*12),new Point(638,8+i*6),true,false);
          }
          dc.DrawGeometry(null,pen,wave);
        }
      }
      var brush=new DrawingBrush(tile);
      brush.Freeze();
      return brush;
    }
    static StackPanel Gauge(Period w,string name,string color) {
      bool known=w!=null;
      double left=known?Math.Max(0,Math.Min(100,100-w.used)):0;
      var data=new StackPanel();
      var value=Txt(known?Math.Round(left)+"%":"—",30,White,true);
      data.Children.Add(Pair(Txt(name,14,"#D6E2EF",true),value));
      var track=new Grid{Height=6};
      track.ColumnDefinitions.Add(new ColumnDefinition{Width=new GridLength(left,GridUnitType.Star)});
      track.ColumnDefinitions.Add(new ColumnDefinition{Width=new GridLength(100-left,GridUnitType.Star)});
      if(left>0)track.Children.Add(Box(null,color,0,3,color));
      data.Children.Add(Gap(Box(track,"#405871",0,3,"#405871"),0,7,0,9));
      const string muted="#C1D4E3";
      data.Children.Add(Row(Symbol("cycle",muted,14),Gap(Txt(known && w.reset>0?Clock(w.reset,"MM-dd HH:mm")+" 重置":"等待更新",12,muted),5)));
      return data;
    }
    void ShowMode(string mode) {
      if(shownMode==mode)return;
      ResetPicker();
      shownMode=mode;
      StyleMode(0,"自动选择","auto",mode=="auto");
      StyleMode(1,"仅官方","shield",mode=="official");
      bool fixedMode=mode!="auto" && mode!="official";
      StyleMode(2,fixedMode?mode:"固定站点","pin",fixedMode);
    }
    void StyleMode(int index,string label,string icon,bool selected) {
      var button=(Button)routes.Children[index];
      if(button!=pin && button.Tag!=null && (bool)button.Tag==selected)return;
      button.Tag=selected;
      button.Height=37;
      button.Background=B(selected?Teal:"Transparent");
      button.BorderThickness=new Thickness(0);
      var color=selected?White:Gray;
      var text=Txt(label,13,color,true);
      var content=Row(Gap(Symbol(icon,color),0,0,6),text);
      if(button==pin) {
        text.MaxWidth=105;
        var arrow=Symbol("down",color,15);
        arrow.RenderTransformOrigin=new Point(.5,.5);
        arrow.RenderTransform=chevron;
        content.Children.Add(Gap(arrow,6));
        button.ToolTip=selected?"固定站点 · "+label:"选择固定使用的站点";
        System.Windows.Automation.AutomationProperties.SetName(button,selected?"固定站点 "+label:"固定站点");
      }
      button.Content=content;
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
    void ChangeInference() {
      var before=cfg;
      var dialog=new InferenceDialog(before);
      Modal(this,dialog);
      if(dialog.DialogResult!=true)return;
      bool transport=dialog.OfficialWebSocket!=before.officialWebSocket;
      if(!transport && dialog.FiveHour==before.fiveHourReserve && dialog.Week==before.weekReserve &&
        dialog.Strict==before.strictReserve && dialog.Alerts==before.quotaAlerts && dialog.CodexIm==before.codexIm)return;
      Save(c=>{
        if(transport)c.officialWebSocket=dialog.OfficialWebSocket;
        if(dialog.FiveHour!=before.fiveHourReserve)c.fiveHourReserve=dialog.FiveHour;
        if(dialog.Week!=before.weekReserve)c.weekReserve=dialog.Week;
        if(dialog.Strict!=before.strictReserve)c.strictReserve=dialog.Strict;
        if(dialog.Alerts!=before.quotaAlerts)c.quotaAlerts=dialog.Alerts;
        if(dialog.CodexIm!=before.codexIm)c.codexIm=dialog.CodexIm;
      });
    }
    // This single writer serializes clicks. While a save is pending, replace
    // the queued choice rather than racing two independent checks or writes.
    DateTime ackDeadline;
    async void ChangeMode(string id) {
      if(!routes.IsEnabled || id==requested || (requested==null && id==cfg.mode && id==state.mode))return;
      requested=id;
      ackDeadline=DateTime.UtcNow.AddMilliseconds(250);
      ShowMode(id);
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
      if(closeAfterSave){closeAfterSave=false;Close();return;}
      Refresh(true);
    }
    void SetupPicker() {
      var view=new ScrollViewer{Content=choices,MaxHeight=270,VerticalScrollBarVisibility=ScrollBarVisibility.Auto,
        HorizontalScrollBarVisibility=ScrollBarVisibility.Disabled,Focusable=false};
      var surface=Box(view,White,5,12,"#CFDBE4");
      surface.Width=268;
      System.Windows.Documents.TextElement.SetFontFamily(surface,Sans);
      picker.Child=surface;
      picker.PlacementTarget=pin;
      PreviewMouseDown+=(s,e)=>{if(!pin.IsMouseOver && !surface.IsMouseOver)DismissPicker();};
      LocationChanged+=(s,e)=>DismissPicker();
      IsVisibleChanged+=(s,e)=>{if(!IsVisible)DismissPicker();};
      Scroller.ScrollChanged+=(s,e)=>{if(e.VerticalChange!=0)DismissPicker();};
      pin.PreviewKeyDown+=(s,e)=>{
        if(e.Key!=Key.Down && e.Key!=Key.Up)return;
        e.Handled=true;
        if(!picker.IsOpen)Choose();
        if(picker.IsOpen)choices.MoveFocus(new TraversalRequest(e.Key==Key.Down?FocusNavigationDirection.First:FocusNavigationDirection.Last));
      };
      KeyboardNavigation.SetDirectionalNavigation(choices,KeyboardNavigationMode.Cycle);
      choices.PreviewKeyDown+=(s,e)=>{
        if(e.Key==Key.Tab || e.Key==Key.Escape){e.Handled=true;DismissPicker();pin.Focus();}
      };
    }
    void DismissPicker() {
      if(!picker.IsOpen)return;
      picker.IsOpen=false;
      chevron.Angle=0;
    }
    void ResetPicker() {
      DismissPicker();
      choices.Children.Clear();
    }
    void BuildChoices() {
      foreach(var p in cfg.providers) {
        bool selected=(requested??cfg.mode)==p.id;
        bool usable=Usable(p);
        var item=Btn("",()=>{DismissPicker();pin.Focus();ChangeMode(p.id);},selected?Mint:"Transparent");
        item.Height=50;
        item.Padding=new Thickness(10,0,10,0);
        item.HorizontalContentAlignment=HorizontalAlignment.Stretch;
        item.IsEnabled=usable;
        var label=SiteLabel(p,true);
        System.Windows.Automation.AutomationProperties.SetName(item,p.id+(selected?" 已固定":""));
        if(!usable)item.Content=Pair(label,Txt(Badge(p,false),12,Gray));
        else if(selected)item.Content=Pair(label,Symbol("check",Teal,17));
        else item.Content=label;
        choices.Children.Add(item);
      }
      ((ScrollViewer)((Border)picker.Child).Child).ScrollToTop();
    }
    void Choose() {
      if(picker.IsOpen){DismissPicker();return;}
      if(cfg.providers.Count==0)return;
      if(choices.Children.Count==0)BuildChoices();
      picker.HorizontalOffset=pin.ActualWidth-((Border)picker.Child).Width;
      picker.IsOpen=true;
      chevron.Angle=180;
    }
    void Move(int from,int to){
      var ids=cfg.providers.Select(p=>p.id).ToArray();
      Save(c=>PriorityList.Reorder(c.providers,ids,from,to));
    }
    void EditModels(Site site) {
      var before=site==null?cfg.officialModels:site.models;
      var dialog=new SiteModels(site,cfg);
      Modal(this,dialog);
      if(dialog.DialogResult!=true)return;
      var picked=dialog.Result;
      if(picked.SequenceEqual(before))return;
      Save(c=>{
        if(site==null)c.officialModels=picked;
        else c.providers.Single(site.Matches).models=picked;
      });
    }
    void Edit(Site site) {
      var editor=new Editor(site,cfg);
      Modal(this,editor);
      if(editor.DialogResult!=true)return;
      var edited=editor.Result;
      if(site!=null && edited!=null && Local.Serialize(site)==Local.Serialize(edited))return;
      Save(c=>{
        if(site==null){c.providers.Add(edited);return;}
        int index=c.providers.FindIndex(site.Matches);
        if(index<0)throw new InvalidOperationException("站点已变更。");
        if(edited==null){c.providers.RemoveAt(index);return;}
        if(edited.baseUrl==site.baseUrl) {
          // Keep changes from another window when this form only toggled WebSocket.
          var current=c.providers[index];
          edited.models=current.models;
          if(edited.webSocket==site.webSocket)edited.webSocket=current.webSocket;
          if(edited.Matches(site) && edited.secret==site.secret) {
            edited.secret=current.secret;
            edited.imported=current.imported;
          }
          if(edited.disabled==site.disabled)edited.disabled=current.disabled;
          if(edited.excludeFromAuto==site.excludeFromAuto)edited.excludeFromAuto=current.excludeFromAuto;
          if(edited.compactEndpoint==site.compactEndpoint && edited.compactTarget==site.compactTarget) {
            edited.compactEndpoint=current.compactEndpoint;
            edited.compactTarget=current.compactTarget;
          }
        }
        c.providers[index]=edited;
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
