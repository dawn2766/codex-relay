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
    readonly CheckBox follow=Check("跟随 Codex 启动，退出后自动休眠",true);
    Payload payload;
    Settings config;
    string previous;
    bool busy;
    public TransferSetup(Discovery demo=null):base("Codex Relay",602) {
      Tools.Children[0].Visibility=Visibility.Collapsed;
      var hero=new StackPanel();
      hero.Children.Add(Txt("优先使用 ChatGPT 订阅",20,White,true));
      hero.Children.Add(Gap(Paragraph("自动模式默认在 5 小时剩余 "+Settings.DefaultFiveHour+"% 或每周剩余 "+Settings.DefaultWeek+"% 时切换。\n在面板中可调整预留值，额度恢复后自动回到官方。","#C1D4E5"),0,8));
      Body.Children.Add(Box(hero,Ink,20,14,Ink));
      Body.Children.Add(Gap(Txt("关联 Codex 中的备用站点",16,Ink,true),0,19,0,3));
      Body.Children.Add(sites);
      Body.Children.Add(Gap(Paragraph("只勾选可信站点。中转时会发送推理所需的对话、代码和工具结果，并按该站费率计费。安装后仍可添加或调整。"),0,12));
      Body.Children.Add(Gap(follow,0,15,0,14));
      Body.Children.Add(Separator());
      Body.Children.Add(Gap(Paragraph("仅设置用户级模型入口和登录启动项。本机入口将处理官方请求与认证头。"),0,10));
      action=Btn("安装并启用",Install,Teal,White);
      action.Height=40;action.MinWidth=140;action.IsEnabled=false;
      restore=Btn("恢复官方直连",Restore);
      restore.Visibility=Visibility.Collapsed;
      Body.Children.Add(Gap(Pair(status,Row(restore,Gap(action,9))),0,15));
      Closing+=(s,e)=>{if(busy)e.Cancel=true;};
      if(demo==null) Loaded+=(s,e)=>Prepare();
      else {previous="";config=TransferFiles.NewSettings("demo","");Populate(demo);}
    }
    async void Prepare() {
      busy=true;
      try {
        var catalog=await Task.Run(()=>{
          payload=new Payload();
          previous=TransferFiles.Read(TransferFiles.SettingsFile);
          string exe=Local.FindCodex();
          if(Local.Run(exe,"login status",18).IndexOf("Logged in using ChatGPT",StringComparison.OrdinalIgnoreCase)<0)
            throw new IOException("请先在 Codex 桌面版中登录 ChatGPT。");
          config=previous==""?TransferFiles.NewSettings(TransferFiles.Root,exe):Local.Parse<Settings>(previous);
          config.node=Path.Combine(TransferFiles.Root,@"bin\node.exe");
          config.executable=exe;config.Validate();
          return Local.Scan(Path.Combine(payload.Folder,@"bin\node.exe"),payload.Folder);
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
        ((TextBlock)((StackPanel)action.Content).Children[0]).Text="更新并启用";
        sites.Children.Add(Gap(Paragraph("保留当前 "+config.providers.Count+" 个站点及其优先级，以下仅列出新增站点。",Teal),0,5));
      }
      follow.IsChecked=!config.alwaysOn;
      if(!data.official)sites.Children.Add(Gap(Paragraph(Discovery.ProviderHelp,Red),0,9));
      foreach(var entry in data.sites) {
        if(config.providers.Any(p=>String.Equals(p.id,entry.id,StringComparison.OrdinalIgnoreCase)))continue;
        var check=Check(entry.id,false);
        var panel=new StackPanel();
        string source=entry.Source();
        panel.Children.Add(Pair(check,source=="缺少密钥"?Pill(source,Red,"#FFF1E6"):Pill(source)));
        panel.Children.Add(Gap(Txt(entry.baseUrl,13,Gray),20,5));
        if(!entry.inline)panel.Children.Add(Gap(Txt(entry.envKey,12,Gray),20,2));
        var card=Box(panel,White,12);
        sites.Children.Add(Gap(card,0,8));
        choices.Add(Tuple.Create(entry,check));
      }
      if(choices.Count==0)sites.Children.Add(Gap(Box(Paragraph(previous==""?
        "没有检测到可关联的独立 API。安装后点击「添加」即可配置站点，配置前只走官方。":"未发现新的可关联站点。")),0,9));
      status.Text="Windows x64  ·  当前用户";
      action.IsEnabled=true;
    }
    async void Restore() {
      if(busy || MessageBox.Show(this,"将移除本工具的入口及快捷方式，并保留站点设置。继续？",Title,MessageBoxButton.OKCancel)!=MessageBoxResult.OK)return;
      busy=true;
      try {
        await Task.Run((Action)TransferFiles.Restore);
        MessageBox.Show(this,"已恢复官方直连。已加载的旧对话会在重新加载后使用原入口。",Title);
        busy=false;Close();
      }catch{Warn("无法安全移除该入口，请检查 config.toml 和文件权限。");}
      finally {busy=false;}
    }
    async void Install() {
      if(busy)return;
      var selection=choices.Where(x=>x.Item2.IsChecked==true).Select(x=>x.Item1).ToList();
      var plan=Local.Parse<Settings>(Local.Serialize(config));
      ImportDialog.Apply(plan.providers,selection);
      plan.alwaysOn=follow.IsChecked!=true;
      busy=true;Body.IsEnabled=false;status.Text="正在检查本机入口…";
      try {
        await Task.Run(()=>TransferFiles.Install(payload,plan,previous));
        TransferFiles.OpenPanel();
        busy=false;Close();
      }catch(Exception ex) {
        status.Text="安装未完成";
        Warn(ex is IOException?ex.Message:"请检查安装目录权限，并关闭旧版面板后重试。");
      }finally{busy=false;Body.IsEnabled=true;}
    }
    // Noninteractive updates never add a previously unapproved site.
    static int Upgrade() {
      string previous=TransferFiles.Read(TransferFiles.SettingsFile);
      if(String.IsNullOrEmpty(previous))return 2;
      var config=Local.Parse<Settings>(previous);
      config.node=Path.Combine(TransferFiles.Root,@"bin\node.exe");
      config.executable=Local.FindCodex();
      using(var package=new Payload()) {
        var existing=Local.Scan(Path.Combine(package.Folder,@"bin\node.exe"),package.Folder);
        foreach(var p in config.providers)
          if(!p.imported && String.IsNullOrEmpty(p.secret) && existing.sites.Any(s=>s.Matches(p)))p.imported=true;
        TransferFiles.Install(package,config,previous);
      }
      return 0;
    }
    [STAThread] static int Main(string[] args) {
      bool fresh;
      using(var mutex=new Mutex(true,Local.Scope+".Setup",out fresh)) {
        if(!fresh)return 1;
        if(args.Contains("--upgrade")) {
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
