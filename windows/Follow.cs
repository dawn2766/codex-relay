using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace CodexRelay {
  // The wait process observes the desktop and file timestamps only. The
  // controller owns TOML parsing, login checks and any change to the entry.
  static class Follow {
    public const string Watcher="RelayWatch.exe", Marker="follow-next";
    public const int WaitForProvider=3;
    static readonly string Root=AppDomain.CurrentDomain.BaseDirectory;
    public static string ConfigPath {
      get {
        string dir=Environment.GetEnvironmentVariable("CODEX_HOME");
        return Path.Combine(String.IsNullOrWhiteSpace(dir)?Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),".codex"):dir,"config.toml");
      }
    }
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
    public static bool Busy(string name) {
      Mutex other;
      if(!Mutex.TryOpenExisting(Scope+name,out other))return false;
      other.Dispose();return true;
    }
    public static bool Pending(string root) {return File.Exists(Path.Combine(root,Marker));}
    static long Skip() {
      // A successful connection or a manual cancellation may remove this
      // marker while the panel is rendering. Never infer consent on failure.
      try {
        using(var stream=new FileStream(Path.Combine(Root,Marker),FileMode.Open,FileAccess.Read,FileShare.Read|FileShare.Delete))
        using(var reader=new StreamReader(stream)) {
          long value;
          if(Int64.TryParse(reader.ReadToEnd(),out value))return value;
        }
      }catch(IOException){}catch(UnauthorizedAccessException){}
      return Int64.MinValue;
    }
#if WATCHER
    static int TryConnect(EventWaitHandle stop) {
      using(var app=Process.Start(new ProcessStartInfo(Path.Combine(Root,"CodexRelay.exe"),"--follow"){
          WorkingDirectory=Root,UseShellExecute=false,CreateNoWindow=true})) {
        // A successful controller keeps running and clears the marker. A
        // refusal exits quickly, without creating a second wait process.
        while(!app.WaitForExit(100))if(stop.WaitOne(0) || !Pending(Root))return -1;
        return app.ExitCode;
      }
    }
    static void Main() {
      try {
        bool first;
        using(var single=new Mutex(true,Scope+".watch",out first))
        using(var stop=new EventWaitHandle(false,EventResetMode.ManualReset,Scope+".watchStop")) {
          if(!first || !Pending(Root))return;
          string marker=Path.Combine(Root,Marker),path=ConfigPath;
          long skip=0,checkedDesktop=0;
          DateTime intent=DateTime.MinValue,checkedFile=DateTime.MinValue,retry=DateTime.MinValue;
          int failures=0;
          do {
            if(!Pending(Root))return;
            var saved=File.GetLastWriteTimeUtc(marker);
            if(saved!=intent) {
              skip=Skip();
              if(skip==Int64.MinValue)continue;
              intent=saved;checkedDesktop=0;
              if(skip<0)return; // Windows startup handles resident mode.
            }
            long current=Desktop();
            // Zero means the last session ended with follow enabled. Prepare
            // the socket at logon, before a desktop or its first thread exists.
            // A manual pause must wait for a different desktop.
            if(current==0?skip!=0:current==skip)continue;
            var stamp=File.GetLastWriteTimeUtc(path);
            if(checkedDesktop==current && checkedFile==stamp) {
              if(DateTime.UtcNow<retry)continue;
            } else failures=0;
            if(Busy("") || Busy(".Setup"))continue;
            // Editors and Codex can replace the file in several writes.
            if(stop.WaitOne(200))return;
            if(stamp!=File.GetLastWriteTimeUtc(path) || !Pending(Root) || Busy(".Setup"))continue;
            checkedDesktop=current;checkedFile=stamp;
            int result=TryConnect(stop);
            if(result==-1)return;
            // No polling of login or quota on a native provider. A slow
            // login, locked config or busy port gets a bounded backoff.
            if(current==0 || result==WaitForProvider)retry=DateTime.MaxValue;
            else {
              failures++;
              retry=DateTime.UtcNow.AddSeconds(failures==1?3:failures==2?15:60);
            }
          } while(!stop.WaitOne(desktop==null?1000:500));
        }
      }catch {Environment.ExitCode=1;}
    }
#else
    public static bool Paused() {
      if(!Pending(Root))return false;
      long skip=Skip();
      if(skip<=0)return false;
      long desktop=Desktop();
      return desktop==0 || skip==desktop;
    }
    public static bool Due(bool resident) {
      if(!Pending(Root))return false;
      long skip=Skip();
      if(resident)return skip==-1;
      long current=Desktop();
      return skip>=0 && (current==0 ? skip==0 || Busy(".launch") : current!=skip);
    }
    public static void OnNextLogin(bool resident) {
      // No process launch while Windows is ending the session.
      Local.Atomic(Path.Combine(Root,Marker),resident?"-1":"0");
    }
    public static void Start(string root) {
      if(!Pending(root))return;
      if(Busy(".watch")) {
        // A rapid off/on can overlap the old helper's final wait.
        EventWaitHandle stopping;
        if(!EventWaitHandle.TryOpenExisting(Scope+".watchStop",out stopping))return;
        using(stopping)if(!stopping.WaitOne(0))return;
        if(!SpinWait.SpinUntil(()=>!Busy(".watch"),500))throw new IOException("跟随助手仍在退出。");
      }
      Process.Start(new ProcessStartInfo(Path.Combine(root,Watcher)){WorkingDirectory=root,
        UseShellExecute=false,CreateNoWindow=true}).Dispose();
    }
    public static void Arm(bool skipCurrent) {
      string file=Path.Combine(Root,Marker);
      long skip=skipCurrent?Desktop():0;
      // A manual exit while the desktop is absent must not immediately
      // start the controller we just stopped.
      Local.Atomic(file,(skipCurrent && skip==0?long.MaxValue:skip).ToString());
      try {Start(Root);} catch {File.Delete(file);throw;}
    }
    public static void Disable(string root) {
      File.Delete(Path.Combine(root,Marker));
      Local.Signal(".watchStop");
    }
#endif
  }
}
