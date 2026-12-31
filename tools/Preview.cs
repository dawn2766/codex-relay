// Synthetic UI fixtures only. Do not read any real status files or site IDs.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

namespace CodexRelay {
  // The preview renders the setup window without unpacking a release.
  static class Package { public static readonly Dictionary<string,string> Files=new Dictionary<string,string>(); }
  class Preview {
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr window,uint msg,IntPtr type,IntPtr value);
    static void CheckIcon(Ui window,int size) {
      var handle=new System.Windows.Interop.WindowInteropHelper(window).Handle;
      IntPtr h=SendMessage(handle,0x7f,new IntPtr(size),IntPtr.Zero);
      if(h==IntPtr.Zero)throw new InvalidDataException("Missing taskbar icon");
      using(var icon=System.Drawing.Icon.FromHandle(h))
      using(var image=icon.ToBitmap()) {
        bool mint=false,orange=false;
        for(int x=0;x<image.Width;x++)for(int y=0;y<image.Height;y++) {
          var p=image.GetPixel(x,y);
          if(p.A>190 && p.G>175 && p.B>140 && p.R<120)mint=true;
          if(p.A>190 && p.R>220 && p.G>85 && p.B<150)orange=true;
        }
        if(!mint || !orange)throw new InvalidDataException("Unexpected taskbar colors");
      }
    }
    static void Render(Ui window,string name) {
      window.ShowInTaskbar=false;
      window.WindowStartupLocation=WindowStartupLocation.Manual;
      window.Left=-10000;
      window.Top=-10000;
      window.Show();
      window.UpdateLayout();
      window.Dispatcher.Invoke(DispatcherPriority.Render,new Action(()=>{}));
      if(name=="dashboard"){CheckIcon(window,0);CheckIcon(window,1);}
      var content=(FrameworkElement)window.Content;
      var image=new RenderTargetBitmap((int)content.ActualWidth*2,(int)content.ActualHeight*2,192,192,PixelFormats.Pbgra32);
      image.Render(content);
      var encoder=new PngBitmapEncoder();encoder.Frames.Add(BitmapFrame.Create(image));
      using(var output=File.Create("assets/"+name+".png"))encoder.Save(output);
      window.Close();
    }
    static T EditorOption<T>(Editor editor) where T:FrameworkElement {
      return editor.Body.Children.OfType<Border>().Select(b=>b.Child).OfType<StackPanel>()
        .SelectMany(group=>group.Children.OfType<T>()).Single();
    }
    static void FillExample(DependencyObject panel) {
      foreach(var item in LogicalTreeHelper.GetChildren(panel)) {
        var child=item as DependencyObject;
        if(child==null)continue;
        var box=child as TextBox;
        if(box==null){FillExample(child);continue;}
        switch(System.Windows.Automation.AutomationProperties.GetName(box)) {
          case "站点 ID":box.Text="North";break;
          case "HTTPS 根地址":box.Text="https://north.example.com/v1";break;
          case "环境变量名":box.Text="NORTH_API_KEY";break;
        }
      }
    }
    [STAThread] static void Main() {
      var ui=new Application{ShutdownMode=ShutdownMode.OnExplicitShutdown};
      var cfg=new Settings{mode="auto",officialModels=new[]{"gpt-6.3-astra"},providers=new List<Site>{
        new Site{id="North",baseUrl="https://north.example.com/v1",inline=true,imported=true,webSocket=true,models=new[]{"gpt-6.3-astra","vendor/code-large"}},
        new Site{id="Orbit",baseUrl="https://orbit.example.com/v1",envKey="RELAY_DEMO_API_KEY",imported=true,excludeFromAuto=true},
        new Site{id="Studio",baseUrl="https://studio.example.org/v1",disabled=true}
      }};
      var now=DateTime.Today.AddHours(10).AddMinutes(24);
      var snapshot=new State{ready=true,mode="auto",login="chatgpt",phase="running",usable=new[]{"North","Orbit"},
        last=new Activity{at=new DateTimeOffset(now).ToUnixTimeSeconds(),kind="ws",site="North",code=101},
        quota=new Quota {updated=new DateTimeOffset(now).ToUnixTimeSeconds(),windows=new[]{
          new Period{mins=300,used=28,reset=new DateTimeOffset(now.AddDays(1).AddHours(3)).ToUnixTimeSeconds()},
          new Period{mins=10080,used=43,reset=new DateTimeOffset(now.AddDays(4)).ToUnixTimeSeconds()}
        }}
      };
      var dash=new Dashboard(false);
      dash.Render(cfg,snapshot);
      Render(dash,"dashboard");
      var official=new SiteModels(null,cfg);
      official.ShowModels(new[]{"gpt-6.3-astra","gpt-6.2-astra","gpt-6.2-sol","gpt-6.1-terra","gpt-6.1-sol","gpt-6-astra"});
      Render(official,"official-models");
      var models=new SiteModels(cfg.providers[0],cfg);
      models.ShowModels(new[]{"gpt-6.3-astra","vendor/code-large","gpt-6.2-astra","gpt-6.2-sol","vendor/code-fast","vendor/code-mini"});
      Render(models,"models");
      var connection=new Editor(cfg.providers[0],cfg);
      var row=(Grid)EditorOption<WebSocketOption>(connection).Children[0];
      row.Children.OfType<Button>().Single().RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
      Render(connection,"connection");
      var catalog=new Discovery{sites=cfg.providers.GetRange(0,2),omitted=1,official=true};
      var direct=new Dashboard(false);
      var stored=new Site{id="Orbit",baseUrl="https://orbit.example.com/v1",excludeFromAuto=true};
      stored.Protect("demo-only");
      direct.Render(new Settings{mode="auto",providers=new List<Site>{
        cfg.providers[0],stored,
        cfg.providers[2]}},new State{detached=true},new Discovery{provider="North",sites=catalog.sites});
      Render(direct,"direct");
      catalog.sites[1].excludeFromAuto=false;
      Render(new ImportDialog(catalog,new List<Site>()),"import");
      Render(new Editor(null,cfg),"editor");
      var example=new Editor(null,cfg);
      FillExample(example.Body);
      Render(example,"endpoint");
      stored.compactTarget="compact";
      var edit=new Editor(stored,cfg);
      EditorOption<Expander>(edit).IsExpanded=true;
      Render(edit,"edit-site");
      Render(new InferenceDialog(cfg),"reserve");
      var version=new Version(Local.Version);
      Render(new UpdateDialog(cfg,new Release{
        tag_name="v"+version.ToString(2)+"."+(version.Build+1),
        assets=new[]{new Release.Asset{name=Updates.FileName,size=34900000}},
        body="## 更新内容\n\n- 改善连接恢复时的状态提示。\n- 优化长对话中的站点切换。\n- 修复窗口最小化后的显示问题。"
      }),"update");
#if PREVIEW_SETUP
      Render(new TransferSetup(catalog),"setup");
#endif
      ui.Shutdown();
    }
  }
}
