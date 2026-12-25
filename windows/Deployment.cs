using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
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
      foreach(string rel in new[]{"bin","src",""}) {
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
    public static string Read(string path) {
      return File.Exists(path)?Utf8.GetString(File.ReadAllBytes(path)):"";
    }
    public static Settings NewSettings(string root,string codex) {
      var listener=new TcpListener(IPAddress.Loopback,0);
      int port;
      try {listener.Start();port=((IPEndPoint)listener.LocalEndpoint).Port;}
      finally {listener.Stop();}
      return new Settings{mode="auto",node=Path.Combine(root,@"bin\node.exe"),executable=codex,
        port=port,prefix="/"+Guid.NewGuid().ToString("N")+"/codex",providers=new List<Site>()};
    }
    static string Endpoint(Settings cfg) {return "http://127.0.0.1:"+cfg.port+cfg.prefix;}
    public static string SetRoute(string original,Settings cfg,bool remove) {
      string bom=original.StartsWith("\uFEFF",StringComparison.Ordinal)?"\uFEFF":"";
      string text=original.Substring(bom.Length);
      var matches=Regex.Matches(text,"(?m)^[ \\t]*[\"']?openai_base_url[\"']?[ \\t]*=[^\\n]*(?:\\n|$)");
      if(matches.Count>0) {
        if(matches.Count!=1 || !Regex.IsMatch(matches[0].Value.Trim(),
           "^openai_base_url\\s*=\\s*[\"']"+Regex.Escape(Endpoint(cfg))+"[\"']\\s*(#.*)?$"))
          throw new IOException("检测到其他 openai_base_url。已保留原配置，请先处理已有模型入口。");
        return remove?bom+text.Remove(matches[0].Index,matches[0].Length):original;
      }
      if(remove)return original;
      return bom+"openai_base_url = \""+Endpoint(cfg)+"\""+(text.Contains("\r\n")?"\r\n":"\n")+text;
    }
    public static void Commit(string path,string original,string next) {
      if(Read(path)!=original)throw new IOException("Codex 配置已变化，请重试。");
      if(original==next)return;
      Directory.CreateDirectory(Path.GetDirectoryName(path));
      Local.Atomic(path,next);
    }
    public static void Shortcut(string file,string root,bool startup,bool remove) {
      string exe=Path.Combine(root,"CodexRelay.exe");
      dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
      dynamic link=shell.CreateShortcut(file);
      if(File.Exists(file) && !String.Equals((string)link.TargetPath,exe,StringComparison.OrdinalIgnoreCase)) {
        if(remove)return;
        throw new IOException("检测到其他程序的同名快捷方式，已停止安装。");
      }
      if(remove){File.Delete(file);return;}
      link.TargetPath=exe;link.WorkingDirectory=root;link.Arguments=startup?"--startup":"";
      link.IconLocation=exe+",0";link.Description="Codex Relay";link.Save();
    }
    static bool IsRunning() {
      foreach(var proc in Process.GetProcessesByName("CodexRelay"))
        using(proc) {
          try {if(proc.SessionId==Process.GetCurrentProcess().SessionId &&
            String.Equals(proc.MainModule.FileName,Exe,StringComparison.OrdinalIgnoreCase))return true;}
          catch{}
        }
      return false;
    }
    static void Stop() {
      if(!IsRunning())return;
      Local.Signal(".closePanel");
      Local.Signal(".stop");
      for(int i=0;i<60 && IsRunning();i++)Thread.Sleep(150);
      if(IsRunning())throw new IOException("请关闭正在编辑站点的窗口后重试。");
    }
    static Process Start(string arguments) {
      return Process.Start(new ProcessStartInfo(Exe,arguments){UseShellExecute=false,WorkingDirectory=Root,
        CreateNoWindow=true,WindowStyle=ProcessWindowStyle.Hidden});
    }
    public static bool Ready(string root,int pid,Settings cfg) {
      try {
        var state=Local.Parse<State>(Read(Path.Combine(root,"runtime.json")));
        if(state==null || !state.listening || state.controller!=pid || (state.desktop && !state.ready))return false;
        using(var sock=new TcpClient())sock.Connect(IPAddress.Loopback,cfg.port);
        return true;
      }catch {return false;}
    }
    public static void Restore() {
      var cfg=Local.Parse<Settings>(Read(SettingsFile));cfg.Validate();
      string path=Local.CodexConfig,old=Read(path);
      Commit(path,old,SetRoute(old,cfg,true));
      for(int i=0;i<Shortcuts.Length;i++)Shortcut(Shortcuts[i],Root,i==1,true);
      Local.Signal(".official");
    }
    public static void Install(Payload payload,Settings cfg,string previous) {
      cfg.Validate();
      string path=Local.CodexConfig,original=Read(path),next=SetRoute(original,cfg,false);
      var scan=Local.Scan(Path.Combine(payload.Folder,@"bin\node.exe"),payload.Folder);
      if(!scan.official)throw new IOException(Discovery.ProviderHelp);
      if(scan.custom && original!=next)
        throw new IOException("检测到其他模型入口，已保留原配置。");
      if(Read(SettingsFile)!=previous)throw new IOException("站点设置已变化，请重新打开安装程序。");
      if(previous!="" && IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpConnections()
        .Any(t=>t.LocalEndPoint.Port==cfg.port && t.State==TcpState.Established))
        throw new IOException("有正在使用的连接。请等任务结束后稍候几秒再安装。");
      bool running=IsRunning();
      if(running)Stop();
      var backups=new Dictionary<string,string>();
      var added=new List<string>();
      string stamp=".relay-"+Guid.NewGuid().ToString("N");
      try {
        var files=Package.Files.Keys.Concat(new[]{"settings.json"});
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
        using(var tray=Start("--startup")) {
          for(int i=0;i<100 && !tray.HasExited && !Ready(Root,tray.Id,cfg);i++)Thread.Sleep(150);
          if(tray.HasExited || !Ready(Root,tray.Id,cfg))
            throw new IOException("本机入口未就绪，安装已回滚。请检查端口或安全软件。");
        }
        for(int i=0;i<Shortcuts.Length;i++) {
          bool existed=File.Exists(Shortcuts[i]);
          Shortcut(Shortcuts[i],Root,i==1,false);
          if(!existed)added.Add(Shortcuts[i]);
        }
        Commit(path,original,next);
      } catch {
        Stop();
        foreach(var file in added)File.Delete(file);
        foreach(var item in backups)File.Replace(item.Value,item.Key,null);
        if(running)Start("--startup").Dispose();
        throw;
      }
      foreach(var backup in backups.Values)try {File.Delete(backup);} catch {}
    }
    public static void OpenPanel(){
      Process.Start(new ProcessStartInfo(Exe,"--panel"){UseShellExecute=false,WorkingDirectory=Root}).Dispose();
    }
  }
}
