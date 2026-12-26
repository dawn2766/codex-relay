using System;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace CodexRelay {
  sealed class UpdateDialog : Ui {
    readonly CancellationTokenSource cancel=new CancellationTokenSource();
    readonly StackPanel details=new StackPanel(),actions=Row();
    readonly CheckBox automatic;
    readonly TextBlock title=Txt("",20,White,true),subtitle=Txt("",13,"#CADEE7");
    readonly int port;
    bool installing;
    public bool HandedOff {get;private set;}

    public UpdateDialog(Settings settings,Release preview=null):base("软件更新",516,true) {
      port=settings.port;
      var hero=new StackPanel();
      hero.Children.Add(title);
      hero.Children.Add(Gap(subtitle,0,6));
      Body.Children.Add(Banner(hero));
      Body.Children.Add(details);
      automatic=Check("每 24 小时自动检查一次",settings.checkUpdates);
      automatic.Click+=(s,e)=>{
        bool on=automatic.IsChecked==true;
        try {Local.Change(c=>c.checkUpdates=on,true);}
        catch {automatic.IsChecked=!on;Warn("自动检查设置未保存，请稍后重试。");}
      };
      var page=Btn("GitHub 发布页",()=>{
        try {Process.Start(new ProcessStartInfo(Updates.Page+"/latest"){UseShellExecute=true});}
        catch {Warn("无法打开浏览器，请访问 github.com/dawn2766/codex-relay/releases");}
      },"Transparent",Teal,"external");
      page.Padding=new Thickness(4,0,0,0);
      Body.Children.Add(Gap(Pair(automatic,page),1,10));
      Body.Children.Add(Gap(Separator(),0,9,0,14));
      actions.HorizontalAlignment=HorizontalAlignment.Right;
      Body.Children.Add(actions);
      Closing+=(s,e)=>{
        cancel.Cancel();
        if(installing)e.Cancel=true;
      };
      // Release notes arrive after WPF has centered the smaller checking view.
      SizeChanged+=(s,e)=>{
        if(Owner!=null && e.HeightChanged && e.PreviousSize.Height>0)
          Top+=(e.PreviousSize.Height-e.NewSize.Height)/2;
      };
      if(preview==null)Loaded+=(s,e)=>CheckNow();
      else ShowRelease(preview);
    }
    static Border Banner(StackPanel hero) {
      var icon=Box(Symbol("update",Signal,25),"#24505E",10,13,"#24505E");
      icon.VerticalAlignment=VerticalAlignment.Center;
      var card=Box(Pair(hero,Gap(icon,10)),Ink,18,15,Ink);
      card.Background=new LinearGradientBrush(Color.FromRgb(20,36,62),Color.FromRgb(21,72,80),14);
      return card;
    }
    void State(string heading,string description,string secondary,string primary=null,Action click=null) {
      title.Text=heading;subtitle.Text=description;
      details.Children.Clear();actions.Children.Clear();
      actions.Children.Add(Btn(secondary,Close));
      if(primary!=null)actions.Children.Add(Gap(Btn(primary,click,Teal,White),9));
    }
    void Failure(string message) {
      State("暂时无法更新","当前版本  v"+Local.Version,"关闭","重新检查",CheckNow);
      details.Children.Add(Gap(Paragraph(message,Red),1,13));
    }
    async void CheckNow() {
      State("正在检查更新…","当前版本  v"+Local.Version,"取消");
      try {
        var result=await Task.Run(()=>Updates.Check(true,cancel.Token));
        if(!IsLoaded)return;
        if(result==null)Failure("另一次检查仍在进行，请稍后重试。");
        else ShowRelease(result);
      }catch(InvalidDataException) {if(IsLoaded)Failure("未找到可校验的正式版安装包。请稍后重试或查看发布页。");}
      catch {if(IsLoaded)Failure("无法连接 GitHub，请检查网络或稍后重试。");}
    }
    void ShowRelease(Release release) {
      if(!Updates.Newer(release.tag_name)) {
        State("已是最新版本","Codex Relay  v"+Local.Version+"   ·   Windows x64","完成");
        return;
      }
      State("发现新版本  "+release.tag_name,"当前版本  v"+Local.Version+"   ·   Windows x64   ·   "+
        (release.Installer.size/1048576d).ToString("0.0")+" MB","稍后","下载并安装",()=>Install(release));
      // Render release notes as inert text. Never navigate to URLs in the body.
      string notes=(release.body??"").Replace("\r","").Trim();
      int end=notes.IndexOf("\n## 升级",StringComparison.Ordinal);
      if(end>=0)notes=notes.Substring(0,end);
      if(notes.Length>1800)notes=notes.Substring(0,1800)+"…";
      notes=Regex.Replace(notes,@"(?m)^#{1,6} +","").Replace("**","").Replace("\x60","");
      notes=Regex.Replace(notes,@"(?m)^[-*] +","•  ");
      notes=Regex.Replace(notes,@"\[([^\]\n]+)\]\([^)]+\)","$1");
      if(notes.Length>0) {
        var text=Paragraph(notes.Trim(),Ink);
        var view=new ScrollViewer{Content=text,MaxHeight=185,VerticalScrollBarVisibility=ScrollBarVisibility.Auto,
          HorizontalScrollBarVisibility=ScrollBarVisibility.Disabled,Focusable=false};
        details.Children.Add(Gap(Box(view,White,14,12),0,12));
      }
      details.Children.Add(Gap(Paragraph("安装包未签名。下载后将核对 SHA-256，等连接空闲后自动安装。站点、密钥和当前模式都会保留。"),1,11));
    }
    async void Install(Release release) {
      if(installing)return;
      installing=true;
      automatic.IsEnabled=false;
      State("正在下载  "+release.tag_name,"0%","取消更新");
      var fill=Box(null,Teal,0,3,Teal);
      var scale=new ScaleTransform(0,1);
      fill.RenderTransform=scale;
      var bar=Box(fill,"#DCE7EC",0,3,"#DCE7EC");bar.Height=6;
      details.Children.Add(Gap(bar,0,16,0,5));
      string file=Path.Combine(Local.Root,"update-"+Guid.NewGuid().ToString("N")+".exe");
      try {
        await Task.Run(async ()=>{
          Updates.Download(release,file,value=>Dispatcher.BeginInvoke(new Action(()=>{
            scale.ScaleX=value/100d;
            subtitle.Text=value==100?"正在校验安装包…":value+"%";
          })),cancel.Token);
          await Updates.Launch(release,file,port,()=>Dispatcher.BeginInvoke(new Action(()=>{
            title.Text="等待连接空闲";
            subtitle.Text="校验通过。连接结束后会自动安装，可随时取消。";
          })),cancel.Token);
        });
        HandedOff=true;
      } catch(InvalidDataException) {Failure("安装包与 GitHub 发布信息不一致，已停止安装。");}
      catch {if(!cancel.IsCancellationRequested)Failure("下载或启动安装包失败。请检查网络、磁盘空间和系统提示。");}
      finally {
        installing=false;
        automatic.IsEnabled=true;
        if(!HandedOff)try {File.Delete(file);}catch(IOException){}catch(UnauthorizedAccessException){}
        if(HandedOff || cancel.IsCancellationRequested)Close();
      }
    }
  }
}
