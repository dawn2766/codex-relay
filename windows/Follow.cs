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
#if RELAY_TEST
    static readonly string[] Names={"RelayFixture.exe"};
#else
    static readonly string[] Names={"Codex.exe","ChatGPT.exe"};
#endif
    // SYSTEM_BASICPROCESS_INFORMATION (winternl.h) uses a counted UTF-16
    // name inside the snapshot. Only materialize names of a matching length.
    [StructLayout(LayoutKind.Sequential)]
    struct BasicProcess {
      public int next;
      public IntPtr id,parent;
      public ulong sequence;
      public ushort nameBytes,maxNameBytes;
      public IntPtr name;
    }
    [DllImport("ntdll.dll")]
    static extern int NtQuerySystemInformation(int infoClass,IntPtr buffer,int capacity,out int used);
#if RELAY_TEST && LEGACY_WINDOWS
    const int SystemBasicProcessInformation=-1; // Force STATUS_INVALID_INFO_CLASS on newer hosts.
#else
    const int SystemBasicProcessInformation=252;
#endif
    const int NotImplemented=unchecked((int)0xC0000002);
    const int InvalidInfoClass=unchecked((int)0xC0000003);
    const int LengthMismatch=unchecked((int)0xC0000004);
    static int basicCapacity=64*1024;
    static bool ReadBasic(IntPtr buffer,int used,ref long started) {
      int size=Marshal.SizeOf<BasicProcess>();
      for(int offset=0;offset<=used-size;) {
        var entry=Marshal.PtrToStructure<BasicProcess>(IntPtr.Add(buffer,offset));
        if(entry.nameBytes!=0) {
          long nameOffset=entry.name.ToInt64()-buffer.ToInt64();
          if(nameOffset<0 || nameOffset>used-entry.nameBytes || (entry.nameBytes&1)!=0)return false;
          foreach(string name in Names) {
            if(entry.nameBytes!=name.Length*2)continue;
            if(String.Equals(name,Marshal.PtrToStringUni(entry.name,name.Length),StringComparison.OrdinalIgnoreCase))
              Consider(entry.id.ToInt32(),name,ref started);
          }
        }
        if(entry.next==0)return true;
        if(entry.next<size || entry.next>used-offset)return false;
        offset+=entry.next;
      }
      return false;
    }
    // Probe the API itself. Older Windows builds reject this information
    // class. Switch to Toolhelp in the same tick and remember that choice.
    static bool TryBasic(ref long started) {
      for(int attempt=0;attempt<2;attempt++) {
        int capacity=basicCapacity;
        if(capacity==0)return false;
        var buffer=Marshal.AllocHGlobal(capacity);
        try {
          int used;
          int status=NtQuerySystemInformation(SystemBasicProcessInformation,buffer,capacity,out used);
          if(status==0)return used>0 && used<=capacity && ReadBasic(buffer,used,ref started);
          if(status==LengthMismatch && used>capacity && used<=16*1024*1024) {
            basicCapacity=used+16*1024;
            continue;
          }
          if(status==InvalidInfoClass || status==NotImplemented)basicCapacity=0;
          return false;
        }catch(EntryPointNotFoundException){basicCapacity=0;return false;}
        finally {Marshal.FreeHGlobal(buffer);}
      }
      return false;
    }
    // Compatibility path for Windows without basic process snapshots.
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
    static void ReadToolhelp(ref long started) {
      using(var snapshot=CreateToolhelp32Snapshot(2,0)) {
        var info=new ProcessEntry{size=(uint)Marshal.SizeOf(typeof(ProcessEntry))};
        if(snapshot.IsInvalid || !Process32First(snapshot,ref info))return;
        do {
          foreach(string name in Names)
            if(String.Equals(info.name,name,StringComparison.OrdinalIgnoreCase))
              Consider((int)info.id,name,ref started);
        } while(Process32Next(snapshot,ref info));
      }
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
    // Both snapshots use the same session, path and oldest-process checks.
    static void Consider(int id,string name,ref long started) {
      Process p=null;
      try {
        p=Process.GetProcessById(id);
        if(!IsDesktop(p,name))return;
        long time=p.StartTime.ToUniversalTime().Ticks;
        if(started==0 || time<started) {
          if(desktop!=null)desktop.Dispose();
          desktop=p;started=time;
        }
      }catch{}finally {if(p!=null && p!=desktop)p.Dispose();}
    }
    public static long Desktop() {
      if(desktop!=null) {
        try {if(!desktop.HasExited)return desktop.StartTime.ToUniversalTime().Ticks;}catch{}
        desktop.Dispose();desktop=null;
      }
      long started=0;
      if(!TryBasic(ref started))ReadToolhelp(ref started);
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
          if(Int64.TryParse(reader.ReadLine(),out value))return value;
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
    [STAThread] static void Main(string[] args) {
      try {
        if(args.Length==1 && args[0]=="--models"){Program.RunModelService();return;}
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
            if(current==0 || current==skip)continue;
            var stamp=File.GetLastWriteTimeUtc(path);
            if(checkedDesktop==current && checkedFile==stamp) {
              if(DateTime.UtcNow<retry)continue;
            } else failures=0;
            if(Busy("") || Busy(".Setup"))continue;
            // Only debounce an actual edit. A stable configuration can be
            // checked immediately on process detection. The controller still
            // validates the latest provider, login and file before committing.
            var quiet=(DateTime.UtcNow-stamp).TotalMilliseconds;
            if(quiet>=0 && quiet<200 && stop.WaitOne(200-(int)quiet))return;
            if(stamp!=File.GetLastWriteTimeUtc(path) || !Pending(Root) || Busy(".Setup"))continue;
            checkedDesktop=current;checkedFile=stamp;
            int result=TryConnect(stop);
            if(result==-1)return;
            // No polling of login or quota on a native provider. A slow
            // login, locked config or busy port gets a bounded backoff.
            if(result==WaitForProvider)retry=DateTime.MaxValue;
            else {
              failures++;
              retry=DateTime.UtcNow.AddSeconds(failures==1?3:failures==2?15:60);
            }
          } while(!stop.WaitOne(desktop==null?1000:500));
        }
      }catch {Environment.ExitCode=1;}
    }
#else
    // Reuse the desktop already identified by Desktop(). Only trust an
    // adjacent CLI in a package directly under the system WindowsApps folder.
    public static string DesktopCli() {
      var app=desktop;
      try {
        if(app==null || app.HasExited)return null;
        string dir=Path.GetDirectoryName(app.MainModule.FileName);
        string package=Path.GetDirectoryName(dir);
        string store=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"WindowsApps");
        if(String.Equals(Path.GetDirectoryName(package),store,StringComparison.OrdinalIgnoreCase) &&
           Path.GetFileName(package).StartsWith("OpenAI.Codex_",StringComparison.OrdinalIgnoreCase))
          return Path.Combine(dir,@"resources\codex.exe");
      } catch { /* A desktop restart can race the lookup. */ }
      return null;
    }
    public static bool Paused() {
      if(!Pending(Root))return false;
      long skip=Skip();
      return skip>0 && skip==Desktop();
    }
    public static bool Due(bool resident) {
      if(!Pending(Root))return false;
      long skip=Skip();
      if(resident)return skip==-1;
      long current=Desktop();
      return skip>=0 && current!=0 && current!=skip;
    }
    static void SaveIntent(string root,long skip) {
      // A missing or empty config is a valid initial OpenAI configuration.
      // Distinguish it from a file truncated later during a provider switch.
      Local.Atomic(Path.Combine(root,Marker),skip+"\n"+File.GetLastWriteTimeUtc(ConfigPath).Ticks);
    }
    public static bool UnchangedConfig() {
      var lines=File.ReadAllLines(Path.Combine(Root,Marker));
      return lines.Length==2 && lines[1]==File.GetLastWriteTimeUtc(ConfigPath).Ticks.ToString();
    }
    public static void OnNextLogin(bool resident) {
      // No process launch while Windows is ending the session.
      SaveIntent(Root,resident?-1:0);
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
    public static void Arm(bool skipCurrent,string root=null) {
      root=root??Root;
      SaveIntent(root,skipCurrent?Desktop():0);
      try {Start(root);} catch {File.Delete(Path.Combine(root,Marker));throw;}
    }
    public static void Disable(string root) {
      File.Delete(Path.Combine(root,Marker));
      Local.Signal(".watchStop");
    }
#endif
  }
}
