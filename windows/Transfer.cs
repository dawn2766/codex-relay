using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;

namespace CodexRelay {
  sealed class TransferSetup : Ui {
    readonly List<Tuple<Site,CheckBox>> choices=new List<Tuple<Site,CheckBox>>();
    readonly Button action,restore;
    readonly TextBlock status=Txt("正在检查本机环境…",12,Gray);
    readonly StackPanel sites=new StackPanel();
    readonly CheckBox automatic=Check("使用「自动选择」（取消勾选则仅使用官方）",true);
    readonly TextBlock note=Paragraph("");
    readonly CheckBox follow=Check("跟随 Codex 启停，退出后只保留启动助手",true);
    Payload payload;
    Settings config;
    string previous;
    bool busy,direct;
    public TransferSetup(Discovery demo=null):base("Codex Relay",602) {
      Tools.Children[0].Visibility=Visibility.Collapsed;
      var hero=new StackPanel();
      hero.Children.Add(Txt("优先使用 ChatGPT 订阅",20,White,true));
      hero.Children.Add(Gap(Paragraph("自动选择默认在 5 小时额度剩 "+Settings.DefaultFiveHour+"% 或每周额度剩 "+Settings.DefaultWeek+"% 时切到备用站点。\n额度恢复后切回官方。可在面板调整预留值。","#C1D4E5"),0,8));
      Body.Children.Add(Box(hero,Ink,20,14,Ink));
      Body.Children.Add(Gap(Txt("关联 Codex 中的备用站点",16,Ink,true),0,19,0,3));
      Body.Children.Add(sites);
      Body.Children.Add(Gap(Paragraph("请只关联可信站点。站点单独计费，可能收到完整对话、代码和工具结果，包括其中的敏感信息。"),0,12));
      Body.Children.Add(Gap(automatic,0,15,0,0));
      Body.Children.Add(Gap(follow,0,12,0,14));
      Body.Children.Add(Separator());
      Body.Children.Add(Gap(note,0,10));
      action=Btn("安装并接入",Install,Teal,White);
      action.Height=40;action.MinWidth=140;action.IsEnabled=false;
      restore=Btn("移除本机入口",Restore);
      restore.Visibility=Visibility.Collapsed;
      Footer(Row(restore,Gap(action,10)),status);
      Closing+=(s,e)=>{if(busy)e.Cancel=true;};
      if(demo==null) Loaded+=(s,e)=>Prepare();
      else {previous="";config=TransferFiles.NewSettings("demo","");Populate(demo);}
    }
    async void Prepare() {
      busy=true;
      try {
        var catalog=await Task.Run(()=>{
          payload=new Payload();
          previous=Entry.Read(TransferFiles.SettingsFile);
          string exe=Local.FindCodex();
          config=previous==""?TransferFiles.NewSettings(TransferFiles.Root,exe):Local.Parse<Settings>(previous);
          config.node=Path.Combine(TransferFiles.Root,@"bin\node.exe");
          config.executable=exe;config.Validate();
          var data=Local.Scan(Path.Combine(payload.Folder,@"bin\node.exe"),payload.Folder);
          if(data.official && !data.custom) {
            try {Entry.CheckLogin(exe);}catch(IOException) {direct=true;}
          }
          return data;
        });
        Populate(catalog);
      }catch(Exception ex){
        status.Text="请检查本机环境后重试";
        sites.Children.Add(Gap(Paragraph(ex is IOException?ex.Message:"请完整下载并检查系统环境。",Red),0,10));
      } finally {
        if(File.Exists(TransferFiles.SettingsFile))restore.Visibility=Visibility.Visible;
        busy=false;
      }
    }
    void Populate(Discovery data) {
      if(previous!="") {
        sites.Children.Add(Gap(Paragraph("保留当前 "+config.providers.Count+" 个站点及其优先级，以下仅列出新增站点。",Teal),0,5));
      }
      follow.IsChecked=!config.alwaysOn;
      bool owned=previous!="" && Entry.Owned(config);
      direct=direct || !data.official || (!owned && data.custom);
      automatic.Visibility=!direct && previous==""?Visibility.Visible:Visibility.Collapsed;
      follow.Visibility=direct?Visibility.Collapsed:Visibility.Visible;
      note.Text=direct?"保留 Codex 当前连接和跟随设置。可在 Relay 面板开启跟随，切回 OpenAI 并使用 ChatGPT 登录后自动接入。":
        "本机网关会处理模型请求和认证头。可在托盘切换推理方式。";
      if(!data.official)sites.Children.Add(Gap(Paragraph(Discovery.ProviderHelp),0,9));
      else if(!owned && data.custom)sites.Children.Add(Gap(Paragraph("检测到其他模型入口，将保留现有配置。"),0,9));
      foreach(var entry in data.sites) {
        if(config.providers.Any(p=>String.Equals(p.id,entry.id,StringComparison.OrdinalIgnoreCase)))continue;
        var check=Check(entry.id,false);
        check.Checked+=(s,e)=>RefreshAction();
        check.Unchecked+=(s,e)=>RefreshAction();
        var panel=new StackPanel();
        string source=entry.Source();
        panel.Children.Add(Pair(check,source=="缺少密钥"?Pill(source,Red,"#FFF1E6"):Pill(source)));
        panel.Children.Add(Gap(Txt(entry.baseUrl,13,Gray),24,5));
        if(!entry.inline)panel.Children.Add(Gap(Txt(entry.envKey,12,Gray),24,2));
        panel.Children.Add(ImportDialog.Exclusion(entry,check));
        var card=Box(panel,White,12);
        sites.Children.Add(Gap(card,0,8));
        choices.Add(Tuple.Create(entry,check));
      }
      if(choices.Count==0)sites.Children.Add(Gap(Box(Paragraph(previous==""?
        "没有检测到可关联的独立 API。安装后点击「添加」即可配置站点，配置前只走官方。":"未发现新的可关联站点。")),0,9));
      status.Text="Windows x64  ·  当前用户";
      RefreshAction();
      action.IsEnabled=!owned || data.official;
    }
    IEnumerable<Site> SelectedSites() {
      return choices.Where(x=>x.Item2.IsChecked==true).Select(x=>x.Item1);
    }
    void RefreshAction() {
      int count=SelectedSites().Count();
      string import="导入 "+count+" 个站点";
      string label;
      if(previous=="" && direct)label=count==0?"仅安装":"安装并"+import;
      else {
        label=previous==""?"安装并接入":direct?"更新并保留直连":"更新并接入";
        if(count>0)label+="（"+import+"）";
      }
      ((TextBlock)((StackPanel)action.Content).Children[0]).Text=label;
      System.Windows.Automation.AutomationProperties.SetName(action,label);
    }
    async void Restore() {
      if(busy || MessageBox.Show(this,"将关闭网关并恢复直连。保留站点设置和快捷方式，下次登录 Windows 不会自动接入。继续？",Title,MessageBoxButton.OKCancel)!=MessageBoxResult.OK)return;
      busy=true;
      try {
        await Task.Run((Action)TransferFiles.Restore);
        MessageBox.Show(this,"已移除 Relay 入口。旧对话重新加载后会使用 Codex 当前的连接设置。",Title);
        busy=false;Close();
      }catch{Warn("无法安全移除该入口，请检查 config.toml 和文件权限。");}
      finally {busy=false;}
    }
    async void Install() {
      if(busy)return;
      var plan=Local.Parse<Settings>(Local.Serialize(config));
      ImportDialog.Apply(plan.providers,SelectedSites().ToList());
      plan.alwaysOn=follow.IsChecked!=true;
      if(previous=="" && !direct)plan.mode=automatic.IsChecked==true?"auto":"official";
      busy=true;Surface.IsEnabled=false;status.Text="正在检查本机入口…";
      try {
        await Task.Run(()=>TransferFiles.Install(payload,plan,previous,direct:direct));
        TransferFiles.OpenPanel();
        busy=false;Close();
      }catch(Exception ex) {
        status.Text="安装未完成";
        Warn(ex is IOException?ex.Message:"请检查安装目录权限，并关闭旧版面板后重试。");
      }finally{busy=false;Surface.IsEnabled=true;}
    }
    // Noninteractive updates never add a previously unapproved site.
    static int Upgrade() {
      string previous=Entry.Read(TransferFiles.SettingsFile);
      if(String.IsNullOrEmpty(previous))return 2;
      var config=Local.Parse<Settings>(previous);
      config.node=Path.Combine(TransferFiles.Root,@"bin\node.exe");
      using(var package=new Payload())TransferFiles.Install(package,config,previous,true);
      return 0;
    }
    // Only a confirmed in-app download requests progress and a return to
    // the panel. Keep --upgrade by itself noninteractive.
    static int UpgradeWithProgress() {
      var app=new Application();
      var progress=new Ui("正在更新 Codex Relay",428,true);
      progress.Body.Children.Add(Ui.Paragraph("正在安装 v"+Local.Version+"，请稍候。站点、密钥和推理设置都会保留。"));
      progress.Body.Children.Add(Ui.Gap(new ProgressBar{IsIndeterminate=true,Height=5,Foreground=Ui.B(Ui.Teal)},0,15));
      int result=3;
      bool busy=true;
      progress.Closing+=(s,e)=>{if(busy)e.Cancel=true;};
      progress.ContentRendered+=async (s,e)=>{
        try {
          result=await Task.Run((Func<int>)Upgrade);
          if(result==0)TransferFiles.OpenPanel();
          else progress.Warn("没有找到可更新的安装，请重新运行完整安装程序。");
        } catch(Exception error) {
          progress.Warn(result==0?"更新已完成，请从开始菜单打开 Codex Relay。":
            error is IOException?error.Message:"更新未完成。请稍后重试，或从 GitHub 发布页下载安装包。");
        } finally {busy=false;progress.Close();}
      };
      app.Run(progress);
      return result;
    }
    [STAThread] static int Main(string[] args) {
      bool fresh;
      using(var mutex=new Mutex(true,Local.Scope+".Setup",out fresh)) {
        bool notify=args.Contains("--upgrade") && args.Contains("--notify");
        if(!fresh) {
          if(notify)MessageBox.Show("另一个安装程序正在运行，请稍后重试。","Codex Relay");
          return 1;
        }
        if(args.Contains("--upgrade")) {
          if(notify)return UpgradeWithProgress();
          try {return Upgrade();}catch{return 3;}
        }
        var app=new Application();
        var dialog=new TransferSetup();
        try {app.Run(dialog);}
        finally {if(dialog.payload!=null)dialog.payload.Dispose();}
        return 0;
      }
    }
  }
}
