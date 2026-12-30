using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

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
    // Only inspect the prefix of a moved entry. Comments and completed
    // strings may contain examples of table headers or even our exact URL.
    // Recovery must also work without Node or a fully valid config file.
    static bool RootLine(string text,int end) {
      bool start=true;
      for(int i=0;i<end;i++) {
        char c=text[i];
        if(c=='\n'){start=true;continue;}
        if(c==' ' || c=='\t' || c=='\r')continue;
        if(c=='#'){while(i+1<end && text[i+1]!='\n')i++;continue;}
        if(start && c=='[')return false;
        start=false;
        if(c!='"' && c!='\'')continue;
        bool multi=i+2<end && text[i+1]==c && text[i+2]==c;
        if(multi)i+=2;
        while(++i<end) {
          if(c=='"' && text[i]=='\\'){i++;continue;}
          if(!multi && text[i]=='\n')return false;
          if(text[i]!=c)continue;
          if(!multi)break;
          int first=i;
          while(i+1<end && text[i+1]==c)i++;
          if(i-first>=2)break;
        }
        if(i>=end)return false;
      }
      return true;
    }
    public static string SetRoute(string original,Settings cfg,bool remove) {
      string bom=original.StartsWith("\uFEFF",StringComparison.Ordinal)?"\uFEFF":"";
      string text=original.Substring(bom.Length);
      var matches=Regex.Matches(text,"(?m)^[ \\t]*[\"']?openai_base_url[\"']?[ \\t]*=[^\\n]*(?:\\n|$)");
      if(matches.Count>0) {
        var matchesHere=Regex.Matches(text,"(?m)^[ \\t]*(?:openai_base_url|\"openai_base_url\"|'openai_base_url')[ \\t]*=[ \\t]*[\"']"+
          Regex.Escape(Endpoint(cfg))+"[\"'][ \\t]*(?:#[^\\r\\n]*)?(?:\\r?\\n|$)");
        foreach(Match owned in matchesHere) {
          if(!RootLine(text,owned.Index))continue;
          if(remove)return bom+text.Remove(owned.Index,owned.Length);
          return original;
        }
        if(matchesHere.Count>0)throw new IOException("无法确认本机入口是否位于配置顶层。请检查 config.toml。");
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
      ClearAliases(path);
      return old!=next;
    }
    // Codex caches /models even with Cache-Control: no-store. Only remove
    // synthetic slugs from a catalogue tagged by this Relay. Never replace a
    // newer cache written by Codex while we were parsing the old one.
    public static void ClearAliases(string configPath) {
      try {
        string path=Path.Combine(Path.GetDirectoryName(configPath),"models_cache.json");
        var old=Read(path);
        if(old.IndexOf("relay-",StringComparison.Ordinal)<0)return;
        var json=new JavaScriptSerializer{MaxJsonLength=Int32.MaxValue};
        var cache=json.Deserialize<Dictionary<string,object>>(old.TrimStart('\uFEFF'));
        if(!Regex.IsMatch(cache["etag"] as string??"","^\"relay-[0-9a-f]{24}\"\\z"))return;
        var kept=new List<object>();
        bool changed=false;
        foreach(var item in (System.Collections.IEnumerable)cache["models"]) {
          var model=(Dictionary<string,object>)item;
          if(Regex.IsMatch(model["slug"] as string??"",@"^relay-[0-9a-f]{24}\z"))changed=true;
          else kept.Add(model);
        }
        if(!changed)return;
        cache["models"]=kept;
        cache["etag"]=null;
        TryCommit(path,old,json.Serialize(cache));
      }catch { /* A locked or malformed cache must not block restoration. */ }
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
