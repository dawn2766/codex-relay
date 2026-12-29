using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace CodexRelay {
  // The on-disk hint is only for the badge and the daily schedule. Never
  // take an executable URL, hash or consent to install from a saved file.
  sealed class UpdateHint {
    public long attempted;
    public string version;
    public bool Recent(long now) {return attempted>0 && now>=attempted && now-attempted<86400;}
    public string Available() {return Updates.Newer(version)?version:null;}
  }

  sealed class Release {
    public string tag_name {get;set;}
    public bool draft {get;set;}
    public bool prerelease {get;set;}
    public string body {get;set;}
    public Asset[] assets {get;set;}
    public sealed class Asset {
      public string name {get;set;}
      public string state {get;set;}
      public long size {get;set;}
      public string digest {get;set;}
    }
    public Asset Installer {get{return assets==null?null:assets.FirstOrDefault(a=>a!=null && a.name==Updates.FileName);}}
  }

  static class Updates {
    public const string FileName="CodexRelay-Setup-x64.exe";
    const string Repo="dawn2766/codex-relay";
    public const string Page="https://github.com/"+Repo+"/releases";
    const string Latest="https://api.github.com/repos/"+Repo+"/releases/latest";
    public static readonly string Cache=Path.Combine(Local.Root,"update.json");
    static readonly Version Installed=new Version(Local.Version);
    static Version Stable(string tag) {
      Version v;
      return Regex.IsMatch(tag??"",@"^v[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}\z") &&
        Version.TryParse(tag.Substring(1),out v) && "v"+v==tag?v:null;
    }
    public static bool Newer(string tag) {return Installed<Stable(tag);}
    public static UpdateHint Hint() {
      try {return Local.Read<UpdateHint>(Cache)??new UpdateHint();}
      catch {return new UpdateHint();}
    }
    static void Remember(UpdateHint hint) {
      try {Local.Atomic(Cache,Local.Serialize(hint));}
      catch(IOException){}catch(UnauthorizedAccessException){}
    }
    public static Release Parse(string text) {
      var r=Local.Parse<Release>(text);
      var version=r==null?null:Stable(r.tag_name);
      if(version==null || r.draft || r.prerelease)throw new InvalidDataException();
      var file=r.Installer;
      if(version>Installed && (file==null || file.state!="uploaded" || file.size<=0 || file.size>128*1024*1024 ||
         !Regex.IsMatch(file.digest??"",@"^sha256:[0-9a-fA-F]{64}\z")))throw new InvalidDataException();
      return r;
    }
    public static bool AssetHost(Uri url) {
      return url.Scheme=="https" && url.IsDefaultPort && url.UserInfo=="" &&
        (url.Host=="release-assets.githubusercontent.com" || url.Host=="objects.githubusercontent.com" ||
         url.Host=="github-releases.githubusercontent.com");
    }
#if RELAY_TEST
    internal static Func<string,Stream> Fixture {get;set;}
#endif
    static void Get(string url,CancellationToken token,Action<Stream> read) {
#if RELAY_TEST
      using(var source=Fixture(url))read(source);
#else
      // No dependency on the gateway, site credentials, GitHub CLI or a login.
      ServicePointManager.SecurityProtocol=SecurityProtocolType.Tls12;
      var uri=new Uri(url);
      for(int hop=0;hop<4;hop++) {
        token.ThrowIfCancellationRequested();
        var request=WebRequest.CreateHttp(uri);
        request.UserAgent="CodexRelay/"+Local.Version;
        request.Accept=url==Latest?"application/vnd.github+json":"application/octet-stream";
        request.AllowAutoRedirect=false;
        request.Timeout=request.ReadWriteTimeout=15000;
        try {
          using(token.Register(request.Abort))
          using(var response=(HttpWebResponse)request.GetResponse()) {
            if(response.StatusCode==HttpStatusCode.OK) {
              using(var stream=response.GetResponseStream())read(stream);
              return;
            }
            if(url==Latest || (int)response.StatusCode<300 || (int)response.StatusCode>=400 ||
              !Uri.TryCreate(uri,response.Headers["Location"],out uri) || !AssetHost(uri))throw new InvalidDataException();
          }
        } catch(WebException ex) {
          if(ex.Response!=null)ex.Response.Close();
          token.ThrowIfCancellationRequested();
          throw;
        }
      }
      throw new InvalidDataException();
#endif
    }
    static void Copy(Stream source,Stream output,long limit,Action<int> progress,CancellationToken token) {
      var bytes=new byte[65536];
      int n,shown=-1;
      while((n=source.Read(bytes,0,bytes.Length))!=0) {
        token.ThrowIfCancellationRequested();
        if(output.Position+n>limit)throw new InvalidDataException();
        output.Write(bytes,0,n);
        int value=(int)(output.Position*100/limit);
        if(progress!=null && value!=shown)progress(shown=value);
      }
    }
    // Synchronous only on a pool thread. The mutex coordinates the tray and
    // a separately opened panel without holding any configuration lock.
    public static Release Check(bool manual,CancellationToken token) {
      using(var check=new Mutex(false,Local.Scope+".checkUpdate")) {
        try {if(!check.WaitOne(manual?16000:0))return null;}
        catch(AbandonedMutexException){}
        try {
          token.ThrowIfCancellationRequested();
          var hint=Hint();
          if(!manual && hint.Recent(Local.Now))return null;
          if(!manual) {
            hint.attempted=Local.Now;
            Remember(hint);
          }
          using(var timeout=CancellationTokenSource.CreateLinkedTokenSource(token))
          using(var data=new MemoryStream()) {
            timeout.CancelAfter(15000);
            Get(Latest,timeout.Token,stream=>Copy(stream,data,1024*1024,null,timeout.Token));
            timeout.Token.ThrowIfCancellationRequested();
            var release=Parse(Encoding.UTF8.GetString(data.ToArray()));
            bool announce=Newer(release.tag_name) && release.tag_name!=hint.version;
            hint.attempted=Local.Now;
            hint.version=release.tag_name;
            Remember(hint);
            return manual || announce?release:null;
          }
        } finally {check.ReleaseMutex();}
      }
    }
    public static void Download(Release release,string path,Action<int> progress,CancellationToken token) {
      if(!Newer(release.tag_name))throw new InvalidDataException();
      using(var file=new FileStream(path,FileMode.CreateNew,FileAccess.Write,FileShare.None)) {
        Get(Page+"/download/"+release.tag_name+"/"+FileName,token,
          source=>Copy(source,file,release.Installer.size,progress,token));
      }
    }
    public static async Task Launch(Release release,string path,int port,Action waiting,CancellationToken token) {
      // Re-read from disk and keep the verified file locked through launch.
      using(var file=File.Open(path,FileMode.Open,FileAccess.Read,FileShare.Read))
      using(var sha=SHA256.Create()) {
        var asset=release.Installer;
        if(file.Length!=asset.size || !String.Equals("sha256:"+BitConverter.ToString(sha.ComputeHash(file)).Replace("-",""),
            asset.digest,StringComparison.OrdinalIgnoreCase))throw new InvalidDataException();
        if(Local.HasConnections(port)) {
          waiting();
          do {Local.Signal(".closeIdle");await Task.Delay(2000,token);} while(Local.HasConnections(port));
        }
        token.ThrowIfCancellationRequested();
#if RELAY_TEST
        Launched=true;
#else
        using(var installer=Process.Start(new ProcessStartInfo(path,"--upgrade --notify"){
          UseShellExecute=true,WorkingDirectory=Local.Root})) {
          if(installer==null)throw new IOException();
        }
#endif
      }
    }
    public static async void Cleanup() {
      // Snapshot only files left by a previous panel. The installer may
      // still be exiting when it hands control to the upgraded panel.
      try {
        var files=Directory.GetFiles(Local.Root,"update-*.exe");
        if(files.Length==0)return;
        await Task.Delay(3000);
        foreach(string path in files) {
          if(!Regex.IsMatch(Path.GetFileName(path),@"^update-[0-9a-f]{32}\.exe\z"))continue;
          try {File.Delete(path);}catch(IOException){}catch(UnauthorizedAccessException){}
        }
      } catch(IOException){}catch(UnauthorizedAccessException){}
    }
#if RELAY_TEST
    internal static bool Launched;
#endif
  }

  // Piggyback on the existing UI timer. RelayWatch never loads this code.
  sealed class UpdateSchedule {
    long due=Local.Now+12;
    public async void Tick(bool enabled,Action<string> announce) {
      if(!enabled || Local.Now<due)return;
      due=Local.Now+3600;
      try {
        var result=await Task.Run(()=>Updates.Check(false,CancellationToken.None));
        if(result!=null)announce(result.tag_name);
      } catch { /* Automatic checks stay silent when GitHub is unreachable. */ }
    }
  }
}
