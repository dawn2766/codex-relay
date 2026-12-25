// Synthetic UI fixtures only. Do not read any real status files or site IDs.
using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

namespace CodexRelay {
  class Preview {
    static void Render(Ui window,string name) {
      window.ShowInTaskbar=false;
      window.WindowStartupLocation=WindowStartupLocation.Manual;
      window.Left=-10000;
      window.Top=-10000;
      window.Show();
      window.UpdateLayout();
      window.Dispatcher.Invoke(DispatcherPriority.Render,new Action(()=>{}));
      var content=(FrameworkElement)window.Content;
      var image=new RenderTargetBitmap((int)content.ActualWidth*2,(int)content.ActualHeight*2,192,192,PixelFormats.Pbgra32);
      image.Render(content);
      var encoder=new PngBitmapEncoder();encoder.Frames.Add(BitmapFrame.Create(image));
      using(var output=File.Create("assets/"+name+".png"))encoder.Save(output);
      window.Close();
    }
    [STAThread] static void Main() {
      var ui=new Application{ShutdownMode=ShutdownMode.OnExplicitShutdown};
      var cfg=new Settings{mode="auto",providers=new List<Site>{
        new Site{id="North",baseUrl="https://north.example.com/v1",inline=true,imported=true},
        new Site{id="Orbit",baseUrl="https://orbit.example.com/v1",envKey="RELAY_DEMO_API_KEY",imported=true},
        new Site{id="Studio",baseUrl="https://studio.example.org/v1",disabled=true}
      }};
      var now=DateTime.Today.AddHours(10).AddMinutes(24);
      var snapshot=new State{ready=true,phase="running",usable=new[]{"North","Orbit"},
        last=new Activity{at=new DateTimeOffset(now).ToUnixTimeSeconds(),kind="http",site="official",code=200},
        quota=new Quota {updated=new DateTimeOffset(now).ToUnixTimeSeconds(),windows=new[]{
          new Period{mins=300,used=28,reset=new DateTimeOffset(now.AddDays(1).AddHours(3)).ToUnixTimeSeconds()},
          new Period{mins=10080,used=43,reset=new DateTimeOffset(now.AddDays(4)).ToUnixTimeSeconds()}
        }}
      };
      var dash=new Dashboard(null,false);
      dash.Render(cfg,snapshot);
      Render(dash,"dashboard");
      var catalog=new Discovery{sites=cfg.providers.GetRange(0,2),omitted=1,official=true};
      Render(new ImportDialog(catalog,new List<Site>()),"import");
      Render(new Editor(null,cfg.providers),"editor");
      Render(new ReserveDialog(cfg),"reserve");
#if PREVIEW_SETUP
      Render(new TransferSetup(catalog),"setup");
#endif
      ui.Shutdown();
    }
  }
}
