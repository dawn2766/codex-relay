using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

namespace CodexRelay {
  // Files are allowlisted at build time. No cabinet entry chooses its own path.
  sealed class Payload : IDisposable {
    public readonly string Folder;
    public Payload() {
      Folder=Path.Combine(Path.GetTempPath(),"CodexRelay-"+Guid.NewGuid().ToString("N"));
      if(Directory.Exists(Folder))throw new IOException("暂存目录冲突，请重试。");
      Directory.CreateDirectory(Folder);
      try {
        using(var stream=Assembly.GetExecutingAssembly().GetManifestResourceStream("Payload.zip"))
        using(var zip=new ZipArchive(stream,ZipArchiveMode.Read))
          foreach(var pair in Package.Files) {
            string file=Path.Combine(Folder,pair.Key);
            Directory.CreateDirectory(Path.GetDirectoryName(file));
            using(var src=zip.GetEntry(pair.Key.Replace('\\','/')).Open())
            using(var dest=File.Open(file,FileMode.CreateNew,FileAccess.ReadWrite,FileShare.None))
            using(var sha=SHA256.Create()) {
              src.CopyTo(dest);
              dest.Position=0;
              if(BitConverter.ToString(sha.ComputeHash(dest)).Replace("-","")!=pair.Value)
                throw new IOException("安装包校验失败，请重新下载。");
            }
          }
      } catch {Dispose();throw;}
    }
    public void Dispose() {
      foreach(string rel in Package.Files.Keys) {
        try { File.Delete(Path.Combine(Folder,rel)); } catch {}
      }
      foreach(string rel in new[]{"bin",@"src\ws\lib",@"src\ws","src",""}) {
        try {Directory.Delete(Path.Combine(Folder,rel),false);} catch {}
      }
    }
  }

  static class TransferFiles {
    static readonly UTF8Encoding Utf8=new UTF8Encoding(false,true);
    public static readonly string Root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"CodexRelay");
    public static readonly string Exe=Path.Combine(Root,"CodexRelay.exe");
    public static readonly string SettingsFile=Path.Combine(Root,"settings.json");
    static readonly string[] Shortcuts={
      Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs),"Codex Relay.lnk"),
      Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup),"Codex Relay.lnk")
    };
    public static Settings NewSettings(string root,string codex) {
      var listener=new TcpListener(IPAddress.Loopback,0);
      int port;
      try {listener.Start();port=((IPEndPoint)listener.LocalEndpoint).Port;}
      finally {listener.Stop();}
      return new Settings{mode="auto",node=Path.Combine(root,@"bin\node.exe"),executable=codex,
        port=port,prefix="/"+Guid.NewGuid().ToString("N")+"/codex",providers=new List<Site>()};
    }
    public static void Shortcut(string file,string root,bool startup) {
      string exe=Path.Combine(root,"CodexRelay.exe");
      dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
      dynamic link=shell.CreateShortcut(file);
      if(File.Exists(file) && !String.Equals((string)link.TargetPath,exe,StringComparison.OrdinalIgnoreCase)) {
        throw new IOException("检测到其他程序的同名快捷方式，已停止安装。");
      }
      bool created=!File.Exists(file);
      link.TargetPath=exe;link.WorkingDirectory=root;link.Arguments=startup?"--startup":"";
      link.IconLocation=Path.Combine(root,ShellIcons.FileName)+",0";link.Description="Codex Relay";
      try {link.Save();ShellIcons.Link(file);}
      catch {if(created)File.Delete(file);throw;}
    }
    // Only v1.9.0 shipped a separate launch action. Do not remove a
    // user-created link with the same name or a different command.
    public static void RemoveLegacyLauncher(string folder,string root) {
      string path=Path.Combine(folder,"Codex + Relay.lnk");
      if(!File.Exists(path) || (File.GetAttributes(path)&FileAttributes.ReparsePoint)!=0)return;
      dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
      dynamic link=shell.CreateShortcut(path);
      if(String.Equals((string)link.TargetPath,Path.Combine(root,"CodexRelay.exe"),StringComparison.OrdinalIgnoreCase) &&
        (string)link.Arguments=="--launch" && (string)link.Description=="确认 Relay 就绪后启动 Codex")
        File.Delete(path);
    }
    const string UninstallKey=@"Software\Microsoft\Windows\CurrentVersion\Uninstall\CodexRelay";
    static void RegisterRemoval() {
      using(var key=Microsoft.Win32.Registry.CurrentUser.CreateSubKey(UninstallKey)) {
        string ps=Path.Combine(Environment.SystemDirectory,@"WindowsPowerShell\v1.0\powershell.exe");
        string run="\""+ps+"\" -NoLogo -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File \""+Path.Combine(Root,"Uninstall.ps1")+"\"";
        key.SetValue("DisplayName","Codex Relay");
        key.SetValue("DisplayVersion",Local.Version);
        key.SetValue("Publisher","dawn2766");
        key.SetValue("DisplayIcon",Path.Combine(Root,ShellIcons.FileName));
        key.SetValue("InstallLocation",Root);
        key.SetValue("UninstallString",run);
        key.SetValue("NoModify",1);
        key.SetValue("NoRepair",1);
      }
    }
    static bool IsRunning() {
      foreach(string name in new[]{"CodexRelay","RelayWatch"})
      foreach(var proc in Process.GetProcessesByName(name))
        using(proc) {
          try {if(proc.SessionId==Process.GetCurrentProcess().SessionId &&
            String.Equals(proc.MainModule.FileName,Path.Combine(Root,name+".exe"),StringComparison.OrdinalIgnoreCase))return true;}
          catch{}
        }
      return false;
    }
    static void Stop(Action beforeStop=null) {
      if(!IsRunning())return;
      if(Local.PanelOpen()) {
        Local.Signal(".closePanel");
        for(int i=0;i<20 && Local.PanelOpen();i++)Thread.Sleep(100);
        if(Local.PanelOpen())throw new IOException("请先保存并关闭正在编辑的窗口，再更新。");
      }
      if(beforeStop!=null)beforeStop();
      Local.Signal(".watchStop");
      Local.Signal(".stop");
      for(int i=0;i<60 && IsRunning();i++)Thread.Sleep(150);
      if(IsRunning())throw new IOException("本机入口仍在使用中，请稍后再更新。");
    }
    static Process Start(string arguments) {
      return Process.Start(new ProcessStartInfo(Exe,arguments){UseShellExecute=false,WorkingDirectory=Root,
        CreateNoWindow=true,WindowStyle=ProcessWindowStyle.Hidden});
    }
    public static bool Ready(string root,int pid,Settings cfg) {
      try {
        var state=Local.Read<State>(Path.Combine(root,"runtime.json"));
        if(state==null || !state.listening || state.controller!=pid || !state.ready || state.unavailable)return false;
        using(var sock=new TcpClient())sock.Connect(IPAddress.Loopback,cfg.port);
        return true;
      }catch {return false;}
    }
    public static void Restore() {
      Follow.Disable(Root);
      Entry.Detach(Local.Read<Settings>(SettingsFile));
      File.Delete(Path.Combine(Root,"models-only"));
      Local.Signal(".retire");
    }
    static void CheckIdle(Settings cfg,string previous) {
      if(Entry.Read(SettingsFile)!=previous)throw new IOException("站点设置已变化，请重新打开安装程序。");
      if(previous=="" || !Local.HasConnections(cfg.port))return;
      if(Local.Signal(".closeIdle"))for(int i=0;i<10;i++) {
        Thread.Sleep(60);
        if(!Local.HasConnections(cfg.port))return;
      }
      throw new IOException("有正在使用的连接。请等任务结束后稍候几秒再安装。");
    }
    public static void Install(Payload payload,Settings cfg,string previous,bool updateOnly=false,bool direct=false) {
      cfg.Validate();
      string path=Entry.PathFor(cfg),original=Entry.Read(path),next=original;
      string detached=Entry.SetRoute(original,cfg,true);
      bool attached=detached!=original;
      // An older release could keep the listener after an explicit exit.
      // Silent updates must never promote it to a paid or automatic gateway.
      string legacyMarker=Path.Combine(Root,"models-only");
      bool restore=updateOnly && File.Exists(legacyMarker);
      bool offline=updateOnly && (!attached || restore);
      bool enable=!offline && !direct;
      bool waitForDesktop=enable && !cfg.alwaysOn && Follow.Desktop()==0;
      if(direct && attached)throw new IOException("本机入口已接入，请先退出 Relay 后再选择直连安装。");
      if(!offline) {
        if(!String.Equals(path,Local.CodexConfig,StringComparison.OrdinalIgnoreCase))
          throw new IOException("Codex 配置目录已变化，请先恢复原入口。");
        cfg.configPath=path;
      }
      if(enable) {
        if(updateOnly)cfg.executable=Local.FindCodex();
        next=Entry.SetRoute(original,cfg,false);
        var scan=Local.Scan(Path.Combine(payload.Folder,@"bin\node.exe"),payload.Folder);
        if(!scan.official)throw new IOException(Discovery.ProviderHelp);
        if(scan.custom && original!=next)
          throw new IOException("检测到其他模型入口，已保留原配置。");
        Entry.CheckLogin(cfg.executable);
        if(waitForDesktop)next=Entry.SetRoute(original,cfg,true);
      }
      CheckIdle(cfg,previous);
      string priorVersion=null;
      using(var existing=Microsoft.Win32.Registry.CurrentUser.OpenSubKey(UninstallKey)) {
        if(existing!=null) {
          if(!String.Equals(existing.GetValue("InstallLocation") as string,Root,StringComparison.OrdinalIgnoreCase))
            throw new IOException("已存在其他位置的同名安装项。");
          priorVersion=existing.GetValue("DisplayVersion","").ToString();
        }
      }
      bool registered=false;
      bool running=IsRunning();
      bool waiting=Follow.Pending(Root);
      if(running)Stop(()=>CheckIdle(cfg,previous));
      var backups=new Dictionary<string,string>();
      var added=new List<string>();
      string stamp=".relay-"+Guid.NewGuid().ToString("N");
      try {
        if(Entry.Read(SettingsFile)!=previous)throw new IOException("设置已更改，请重新打开安装程序。");
        var files=offline?Package.Files.Keys.AsEnumerable():Package.Files.Keys.Concat(new[]{"settings.json"});
        foreach(string rel in files) {
          string target=Path.Combine(Root,rel),tmp=target+stamp+".new";
          Directory.CreateDirectory(Path.GetDirectoryName(target));
          try {
            if(rel=="settings.json")File.WriteAllText(tmp,Local.Serialize(cfg),Utf8);
            else File.Copy(Path.Combine(payload.Folder,rel),tmp);
            if(File.Exists(target)) {
              string backup=target+stamp+".old";
              File.Replace(tmp,target,backup);backups.Add(target,backup);
            } else {File.Move(tmp,target);added.Add(target);}
          }finally {if(File.Exists(tmp))File.Delete(tmp);}
        }
        if(enable && !waitForDesktop)using(var tray=Start("--startup --installing")) {
          for(int i=0;i<100 && !tray.HasExited && !Ready(Root,tray.Id,cfg);i++)Thread.Sleep(150);
          if(tray.HasExited || !Ready(Root,tray.Id,cfg))
            throw new IOException("本机入口未就绪，安装已回滚。请检查端口或安全软件。");
        }
        for(int i=0;!offline && i<Shortcuts.Length;i++) {
          bool existed=File.Exists(Shortcuts[i]);
          if(existed) {
            string backup=Shortcuts[i]+stamp+".old";
            File.Copy(Shortcuts[i],backup);backups.Add(Shortcuts[i],backup);
          }
          Shortcut(Shortcuts[i],Root,i==1);
          if(!existed)added.Add(Shortcuts[i]);
        }
        registered=true;
        RegisterRemoval();
        ShellIcons.Update(Exe);
        Entry.Commit(path,original,restore?detached:next);
      } catch {
        Stop();
        foreach(var file in added)File.Delete(file);
        foreach(var item in backups)File.Replace(item.Value,item.Key,null);
        if(running)Start("--startup").Dispose();
        if(registered)try {
          if(priorVersion==null)Microsoft.Win32.Registry.CurrentUser.DeleteSubKey(UninstallKey,false);
          else using(var k=Microsoft.Win32.Registry.CurrentUser.OpenSubKey(UninstallKey,true))k.SetValue("DisplayVersion",priorVersion);
        }catch{}
        throw;
      }
      // Older versions could leave cached models even after a full exit.
      if(!enable || waitForDesktop)Entry.ClearAliases(path);
      try {File.Delete(legacyMarker);} catch { /* Obsolete since 1.19. */ }
      if(enable) {
        try {File.Delete(Path.Combine(Root,"resume-on-start"));} catch {}
        try {Local.Signal(".configure");} catch {}
      }
      foreach(var backup in backups.Values)try {File.Delete(backup);} catch {}
      if(waitForDesktop)Follow.Arm(false,Root);
      else if(waiting) {
        if(enable || restore)Follow.Disable(Root);
        else if(!cfg.alwaysOn)Follow.Start(Root);
      }
      if(priorVersion=="1.9.0")try {
        RemoveLegacyLauncher(Environment.GetFolderPath(Environment.SpecialFolder.Programs),Root);
      }catch { /* A locked legacy shortcut must not fail a completed update. */ }
    }
    public static void OpenPanel(){
      Process.Start(new ProcessStartInfo(Exe,"--panel"){UseShellExecute=false,WorkingDirectory=Root}).Dispose();
    }
  }
}
