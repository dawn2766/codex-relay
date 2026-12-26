using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace CodexRelay {
  // Shared by the controller and a small, separate wait process. The latter
  // has no gateway, tray, credentials, Node runtime or access to Codex settings.
  static class Follow {
    public const string Watcher="RelayWatch.exe", Marker="follow-next";
    static readonly string Root=AppDomain.CurrentDomain.BaseDirectory;
#if RELAY_TEST
    public static readonly string Scope=@"Local\CodexRelay.Test."+Path.GetFileName(Root.TrimEnd('\\'));
#else
    public static readonly string Scope=@"Local\CodexRelay."+System.Security.Principal.WindowsIdentity.GetCurrent().User.Value;
#endif
    static readonly int Session=Process.GetCurrentProcess().SessionId;
    static Process desktop;
    // Enumerate names once per probe. Process.GetProcessesByName builds a
    // full .NET process/thread snapshot for each name on .NET Framework.
    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
    struct ProcessEntry {
      public uint size,usage,id;
      public IntPtr heap;
      public uint module,threads,parent;
      public int priority;
      public uint flags;
      [MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)] public string name;
    }
    [DllImport("kernel32.dll")]
    static extern SafeFileHandle CreateToolhelp32Snapshot(uint flags,uint process);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode)]
    static extern bool Process32First(SafeFileHandle snapshot,ref ProcessEntry info);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode)]
    static extern bool Process32Next(SafeFileHandle snapshot,ref ProcessEntry info);
    static bool Candidate(string name) {
#if RELAY_TEST
      return String.Equals(name,"RelayFixture.exe",StringComparison.OrdinalIgnoreCase);
#else
      return String.Equals(name,"ChatGPT.exe",StringComparison.OrdinalIgnoreCase) ||
        String.Equals(name,"Codex.exe",StringComparison.OrdinalIgnoreCase);
#endif
    }
    static bool IsDesktop(Process p,string name) {
      if(p.SessionId!=Session)return false;
      string path=p.MainModule.FileName;
#if RELAY_TEST
      return String.Equals(path,Path.Combine(Root,"RelayFixture.exe"),StringComparison.OrdinalIgnoreCase);
#else
      return path.IndexOf(@"\OpenAI.Codex_",StringComparison.OrdinalIgnoreCase)>=0 &&
        path.EndsWith(@"\app\"+name,StringComparison.OrdinalIgnoreCase);
#endif
    }
    // Cache the oldest matching process, not an arbitrary Electron renderer
    // or resources\codex.exe (which also runs the quota client).
    public static long Desktop() {
      if(desktop!=null) {
        try {if(!desktop.HasExited)return desktop.StartTime.ToUniversalTime().Ticks;}catch{}
        desktop.Dispose();desktop=null;
      }
      long started=0;
      using(var snapshot=CreateToolhelp32Snapshot(2,0)) {
        var info=new ProcessEntry{size=(uint)Marshal.SizeOf(typeof(ProcessEntry))};
        if(snapshot.IsInvalid || !Process32First(snapshot,ref info))return 0;
        do {
          if(!Candidate(info.name))continue;
          Process p=null;
          try {
            p=Process.GetProcessById((int)info.id);
            if(!IsDesktop(p,info.name))continue;
            long time=p.StartTime.ToUniversalTime().Ticks;
            if(started==0 || time<started) {
              if(desktop!=null)desktop.Dispose();
              desktop=p;started=time;
            }
          }catch{}finally {if(p!=null && p!=desktop)p.Dispose();}
        } while(Process32Next(snapshot,ref info));
      }
      return started;
    }
    static bool Busy(string name) {
      Mutex other;
      if(!Mutex.TryOpenExisting(Scope+name,out other))return false;
      other.Dispose();return true;
    }
    public static bool Pending(string root) {return File.Exists(Path.Combine(root,Marker));}
    static long Skip() {
      return Int64.Parse(File.ReadAllText(Path.Combine(Root,Marker)));
    }
#if WATCHER
    static void Main() {
      try {
        bool first;
        using(var single=new Mutex(true,Scope+".watch",out first))
        using(var stop=new EventWaitHandle(false,EventResetMode.ManualReset,Scope+".watchStop")) {
          if(!first || !Pending(Root))return;
          long skip=Skip();
          if(skip<0)return; // Only the Windows startup entry handles resident mode.
          do {
            if(!Pending(Root))return;
            long current=Desktop();
            if(current!=0 && current!=skip && !Busy("") && !Busy(".Setup")) {
              using(var app=Process.Start(new ProcessStartInfo(Path.Combine(Root,"CodexRelay.exe"),"--follow"){
                WorkingDirectory=Root,UseShellExecute=false,CreateNoWindow=true}))return;
            }
          } while(!stop.WaitOne(1000));
        }
      }catch {Environment.ExitCode=1;}
    }
#else
    public static bool Due(bool resident) {
      if(!Pending(Root))return false;
      long skip=Skip();
      if(resident)return skip==-1;
      long current=Desktop();
      return skip>=0 && current!=0 && current!=skip;
    }
    public static void OnNextLogin(bool resident) {
      // No process launch while Windows is ending the session.
      Local.Atomic(Path.Combine(Root,Marker),resident?"-1":"0");
    }
    public static void Start(string root) {
      if(!Pending(root) || Busy(".watch"))return;
      Process.Start(new ProcessStartInfo(Path.Combine(root,Watcher)){WorkingDirectory=root,
        UseShellExecute=false,CreateNoWindow=true}).Dispose();
    }
    public static void Arm(bool skipCurrent) {
      string file=Path.Combine(Root,Marker);
      Local.Atomic(file,(skipCurrent?Desktop():0).ToString());
      try {Start(Root);} catch {File.Delete(file);throw;}
    }
    public static void Disable(string root) {
      File.Delete(Path.Combine(root,Marker));
      Local.Signal(".watchStop");
    }
#endif
  }
}
