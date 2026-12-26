using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace CodexRelay {
  // A separate Start menu action can order a cold start, including when
  // Windows has not yet run the user's login items. Never patch Codex links.
  static class Launch {
    public const int TimeoutSeconds=15;
    static void Prepare() {
      var cfg=Local.Load();
      if(!String.Equals(Entry.PathFor(cfg),Local.CodexConfig,StringComparison.OrdinalIgnoreCase))
        throw new IOException("Codex 配置目录已更改，请先检查 Relay 设置。");
      using(var ready=new EventWaitHandle(false,EventResetMode.AutoReset,Local.Scope+".launchReady")) {
        Process controller=null;
        try {
          if(!Local.Running()) {
            bool owned=Entry.Owned(cfg);
            if(!owned && !Follow.Due(cfg.alwaysOn))
              throw new IOException("Relay 已停用。请先在 Codex Relay 面板接入，或从原图标启动 Codex 直连。");
            controller=Process.Start(new ProcessStartInfo(Application.ExecutablePath,owned?"--startup":"--follow"){
              WorkingDirectory=Local.Root,UseShellExecute=false,CreateNoWindow=true});
          }
          bool requested=false;
          var elapsed=Stopwatch.StartNew();
          while(elapsed.Elapsed.TotalSeconds<TimeoutSeconds) {
            if(!requested)requested=Local.Signal(".prepare");
            if(ready.WaitOne(requested?100:25)) {
              if(!Follow.Busy(".Setup") && Local.Running() && Entry.Owned(cfg))return;
              break;
            }
            if(controller!=null && controller.HasExited && !Local.Running()) {
              if(controller.ExitCode==Follow.WaitForProvider)
                throw new IOException("当前服务商或自定义入口不适用。请从原图标启动 Codex，或先切回 OpenAI。");
              break;
            }
            if(requested && !Local.Running())break;
          }
          throw new IOException("未确认 Relay 就绪，已取消启动。请检查 ChatGPT 登录、模型入口和 Relay 状态后重试。");
        } finally {if(controller!=null)controller.Dispose();}
      }
    }
    public static void Run() {
      try {
        bool first;
        using(var single=new Mutex(true,Local.Scope+".launch",out first)) {
          if(!first)return;
          if(Follow.Busy(".Setup"))throw new IOException("正在安装或卸载 Relay，请稍后再启动。");
          // Re-activating an existing application cannot rebind loaded
          // threads. In particular it must not undo a manual pause.
          if(Follow.Desktop()==0)Prepare();
          Activate();
        }
      } catch(Exception e) {
        Environment.ExitCode=2;
#if RELAY_TEST
        Debug.WriteLine(e.GetType().Name);
#else
        MessageBox.Show(e is IOException?e.Message:"无法启动桌面应用，请检查 Windows 版 Codex 是否已安装。",
          "Codex + Relay",MessageBoxButtons.OK,MessageBoxIcon.Warning);
#endif
      }
    }
#if RELAY_TEST
    static void Activate() {
      Process.Start(new ProcessStartInfo(Path.Combine(Local.Root,"RelayFixture.exe"),"launch"){
        UseShellExecute=false,WorkingDirectory=Local.Root,CreateNoWindow=true}).Dispose();
    }
#else
    [ComImport,Guid("2E941141-7F97-4756-BA1D-9DECDE894A3D"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ActivationManager {
      void ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string app,
        [MarshalAs(UnmanagedType.LPWStr)] string args,uint options,out uint pid);
    }
    static void Activate() {
      // Package family + application id is stable across Store updates.
      var type=Type.GetTypeFromCLSID(new Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C"));
      var manager=(ActivationManager)Activator.CreateInstance(type);
      uint pid;
      try {manager.ActivateApplication("OpenAI.Codex_2p2nqsd0c76g0!App",null,0,out pid);}
      finally {Marshal.ReleaseComObject(manager);}
    }
#endif
  }
}
