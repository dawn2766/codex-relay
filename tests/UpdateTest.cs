using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;

namespace CodexRelay {
  // Uses a private test directory and a fake transport. No real installer runs.
  static class UpdateTest {
    static void Require(bool value,string label) {
      if(!value)throw new Exception("Update check failed: "+label);
    }
    static void Reject(Action action) {
      try {action();}
      catch(InvalidDataException){return;}
      throw new Exception("Accepted invalid release or installer");
    }
    static T Field<T>(UpdateDialog dialog,string name) {
      return (T)typeof(UpdateDialog).GetField(name,BindingFlags.Instance|BindingFlags.NonPublic).GetValue(dialog);
    }
    static void Click(UpdateDialog dialog,int index) {
      var actions=Field<StackPanel>(dialog,"actions");
      ((Button)actions.Children[index]).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
    }
    static async Task<UpdateDialog> Open(Settings cfg) {
      var dialog=new UpdateDialog(cfg){Opacity=0,ShowInTaskbar=false,ShowActivated=false};
      dialog.Show();
      await ModeTest.Wait(()=>Field<StackPanel>(dialog,"actions").Children.Count==2);
      Require(Field<TextBlock>(dialog,"title").Text.StartsWith("发现新版本"),"release preview");
      return dialog;
    }
    public static async Task Run() {
      var cfg=Local.Load();
      Require(Local.Parse<Settings>("{}").checkUpdates,"legacy default");
      var bytes=Encoding.UTF8.GetBytes("fixture");
      string digest;
      using(var sha=SHA256.Create())digest="sha256:"+BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-","").ToLowerInvariant();
      string tag="v"+(new Version(Local.Version).Major+1)+".0.0";
      string info=Local.Serialize(new{tag_name=tag,body="## Example\n\n- Text",draft=false,prerelease=false,
        assets=new[]{new{name=Updates.FileName,state="uploaded",size=bytes.Length,digest=digest,browser_download_url="https://other.example/test"}}});
      Require(!Updates.Newer(null) && !Updates.Newer("v"+Local.Version) && !Updates.Newer("v1.9.99") && Updates.Newer(tag),"version order");
      foreach(string bad in new[]{info.Replace(tag,tag+"-rc1"),info.Replace(tag,"v01.1.1"),info.Replace("false","true"),
        info.Replace(Updates.FileName,"other.exe"),info.Replace("uploaded","pending"),info.Replace(digest,""),info.Replace("\"size\":7","\"size\":150000000")})
        Reject(()=>Updates.Parse(bad));
      Require(Updates.AssetHost(new Uri("https://release-assets.githubusercontent.com/download")) &&
        !Updates.AssetHost(new Uri("http://objects.githubusercontent.com/x")) &&
        !Updates.AssetHost(new Uri("https://objects.githubusercontent.com.invalid/x")) &&
        !Updates.AssetHost(new Uri("https://objects.githubusercontent.com:8443/x")),"redirect hosts");
      var clock=new UpdateHint{attempted=100};
      Require(clock.Recent(86499) && !clock.Recent(86500) && !clock.Recent(99),"24-hour boundary and clock rollback");
      int checks=0,downloads=0;
      Updates.Fixture=url=>{
        if(url=="https://api.github.com/repos/dawn2766/codex-relay/releases/latest") {
          checks++;return new MemoryStream(Encoding.UTF8.GetBytes(info));
        }
        Require(url==Updates.Page+"/download/"+tag+"/"+Updates.FileName,"fixed download address");
        downloads++;return new MemoryStream(bytes);
      };
      var none=CancellationToken.None;
      var release=Updates.Check(false,none);
      Require(release!=null && Updates.Hint().Available()==tag && Updates.Check(false,none)==null && checks==1,"daily schedule");
      Local.Atomic(Updates.Cache,Local.Serialize(new UpdateHint{attempted=Local.Now-86400,version=tag}));
      Require(Updates.Check(false,none)==null && checks==2,"no repeated alert");
      var available=Updates.Fixture;
      Local.Atomic(Updates.Cache,Local.Serialize(new UpdateHint{version=tag}));
      Updates.Fixture=url=>{throw new WebException("offline");};
      try {Updates.Check(false,none);throw new Exception("Missing offline error");}
      catch(WebException){}
      Require(Updates.Check(false,none)==null && Updates.Hint().Available()==tag,"throttle failed auto checks without losing badge");
      Updates.Fixture=available;
      var prompt=await Open(cfg);
      var toggle=Field<CheckBox>(prompt,"automatic");
      foreach(bool enabled in new[]{false,true}) {
        toggle.IsChecked=enabled;
        toggle.RaiseEvent(new RoutedEventArgs(CheckBox.ClickEvent));
        Require(Local.Load().checkUpdates==enabled,"persist automatic check choice");
      }
      Click(prompt,0);
      Require(!prompt.IsVisible && checks==3 && downloads==0,"manual bypass and postpone before download");
      Console.WriteLine("OK  update schedule, release filtering, fixed endpoints, manual check, opt-out and defer");

      string temp=Path.Combine(Local.Root,"fixture.bin");
      Action verify=()=>Updates.Launch(release,temp,0,()=>{},none).GetAwaiter().GetResult();
      File.WriteAllText(temp,"changed");Reject(verify);
      File.WriteAllText(temp,"short");Reject(verify);
      File.Delete(temp);
      release.Installer.size--;
      Reject(()=>Updates.Download(release,temp,null,none));
      release.Installer.size++;
      File.Delete(temp);
      Require(!Updates.Launched,"reject wrong size or SHA-256");
      var listener=new TcpListener(IPAddress.Loopback,0);
      listener.Start();
      try {
        cfg.port=((IPEndPoint)listener.LocalEndpoint).Port;
        using(var client=new TcpClient("127.0.0.1",cfg.port))
        using(var server=listener.AcceptTcpClient()) {
          prompt=await Open(cfg);
          Click(prompt,1);
          await ModeTest.Wait(()=>Field<TextBlock>(prompt,"title").Text=="等待连接空闲");
          Require(!Updates.Launched && downloads==2,"hold installer during a live connection");
          Click(prompt,0);
          await ModeTest.Wait(()=>!prompt.IsVisible);
          Require(!prompt.HandedOff && !Updates.Launched && Directory.GetFiles(Local.Root,"update-*.exe").Length==0,"cancel and clean");
          prompt=await Open(cfg);
          Click(prompt,1);
          await ModeTest.Wait(()=>Field<TextBlock>(prompt,"title").Text=="等待连接空闲");
        }
        await ModeTest.Wait(()=>!prompt.IsVisible,5000);
        Require(Updates.Launched && prompt.HandedOff && downloads==3,"confirmed update on idle");
      } finally {listener.Stop();}
      Updates.Cleanup();
      await ModeTest.Wait(()=>Directory.GetFiles(Local.Root,"update-*.exe").Length==0,5000);
      File.Delete(Updates.Cache);
      Updates.Fixture=null;
      Console.WriteLine("OK  update hash and size rejection, confirmation, active connection, cancellation, handoff and cleanup");
    }
  }
}
