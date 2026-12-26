using System;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace CodexRelay {
  // Both setup and the tray own exactly one root TOML setting. Never restore
  // a whole saved config: users and Codex continue to edit that file.
  static class Entry {
    // A native provider or a different gateway owns this configuration.
    // Until it changes, another login check cannot make the entry eligible.
    public sealed class OtherProvider : IOException {
      public OtherProvider(string message):base(message){}
    }
    static readonly UTF8Encoding Utf8=new UTF8Encoding(false,true);
    public static string Read(string path) {
      return File.Exists(path)?Utf8.GetString(File.ReadAllBytes(path)):"";
    }
    public static string PathFor(Settings cfg) {
      return String.IsNullOrEmpty(cfg.configPath)?Local.CodexConfig:cfg.configPath;
    }
    public static string Endpoint(Settings cfg){return "http://127.0.0.1:"+cfg.port+cfg.prefix;}
    public static string SetRoute(string original,Settings cfg,bool remove) {
      string bom=original.StartsWith("\uFEFF",StringComparison.Ordinal)?"\uFEFF":"";
      string text=original.Substring(bom.Length);
      var matches=Regex.Matches(text,"(?m)^[ \\t]*[\"']?openai_base_url[\"']?[ \\t]*=[^\\n]*(?:\\n|$)");
      if(matches.Count>0) {
        var owned=Regex.Match(text,"(?m)^[ \\t]*(?:openai_base_url|\"openai_base_url\"|'openai_base_url')[ \\t]*=[ \\t]*[\"']"+
          Regex.Escape(Endpoint(cfg))+"[\"'][ \\t]*(?:#[^\\r\\n]*)?(?:\\r?\\n|$)");
        if(owned.Success) {
          var before=text.Substring(0,owned.Index);
          if(Regex.IsMatch(before,@"(?m)^[ \t]*\[") || before.Contains("\"\"\"") || before.Contains("'''"))
            throw new IOException("无法确认本机入口是否位于配置顶层。请检查 config.toml。");
          if(remove)return bom+text.Remove(owned.Index,owned.Length);
          return original;
        }
        if(remove && text.IndexOf(Endpoint(cfg),StringComparison.Ordinal)<0)return original;
        throw new IOException("检测到其他 openai_base_url，已保留原配置。");
      }
      if(remove) {
        if(text.Contains(Endpoint(cfg)))throw new IOException("无法安全移除本机入口，请检查配置格式。");
        return original;
      }
      return bom+"openai_base_url = \""+Endpoint(cfg)+"\""+(text.Contains("\r\n")?"\r\n":"\n")+text;
    }
    static bool TryCommit(string path,string original,string next) {
      if(Read(path)!=original)return false;
      if(original==next)return true;
      Directory.CreateDirectory(Path.GetDirectoryName(path));
      Local.Atomic(path,next);
      return true;
    }
    public static void Commit(string path,string original,string next) {
      if(!TryCommit(path,original,next))throw new IOException("Codex 配置已变化，请重试。");
    }
    public static bool Owned(Settings cfg) {
      var text=Read(PathFor(cfg));
      return SetRoute(text,cfg,true)!=text;
    }
    public static bool Detach(Settings cfg) {
      // Recovery depends only on the owned endpoint. Broken station settings
      // must not strand Codex behind an unusable local gateway.
      cfg.ValidateEntry();
      string path=PathFor(cfg),old=Read(path),next=SetRoute(old,cfg,true);
      Commit(path,old,next);
      return old!=next;
    }
    public static void CheckLogin(string exe) {
      try {
        if(Local.Run(exe,"login status",15).IndexOf("Logged in using ChatGPT",StringComparison.OrdinalIgnoreCase)>=0)return;
      }catch(IOException){}
      throw new IOException(Discovery.LoginHelp);
    }
    // A false result means the file changed during validation. Only an
    // automatic connection may retry, and only after a fresh validation.
    public static Func<bool> PrepareConnection(Settings cfg,Func<string> findCodex,bool automatic) {
      if(!String.Equals(PathFor(cfg),Local.CodexConfig,StringComparison.OrdinalIgnoreCase))
        throw new IOException("Codex 配置目录已更改，请检查 CODEX_HOME 后重试。");
      var old=Read(PathFor(cfg));
      if(automatic && String.IsNullOrWhiteSpace(old.TrimStart('\uFEFF')) && !Follow.UnchangedConfig())
        throw new IOException("等待 Codex 配置恢复。");
      var scan=Local.Scan(cfg.node,Local.Root);
      if(!scan.official)throw new OtherProvider(Discovery.ProviderHelp);
      if(scan.custom && SetRoute(old,cfg,true)==old)throw new OtherProvider("检测到其他模型入口。");
      string next=SetRoute(old,cfg,false);
      if(!File.Exists(cfg.executable))cfg.executable=findCodex();
      CheckLogin(cfg.executable);
      // Bind the port before publishing an endpoint. Commit rechecks the file.
      return ()=>TryCommit(PathFor(cfg),old,next);
    }
  }
}
