using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;

namespace CodexRelay {
  // Only the preference is saved. A probe uses the saved endpoint and
  // credentials, with an optional model that never changes the picker.
  sealed class ConnectionDialog : Ui {
    class Probe {public string status {get;set;} public int code {get;set;} public int? ms {get;set;}}
    readonly Site site;
    readonly Settings settings;
    readonly CheckBox preferSocket;
    readonly TextBox field;
    readonly TextBlock hint=Paragraph("");
    readonly Button test;
    public bool WebSocket {get{return preferSocket.IsChecked==true;}}
    string Model {get{return field.Text.Trim();}}

    public ConnectionDialog(Site saved,Settings cfg):base("连接设置",510,true) {
      site=saved;
      settings=cfg;
      bool official=site==null;
      var source=new StackPanel();
      source.Children.Add(Txt(official?"ChatGPT 订阅":site.id,16,Ink,true));
      if(!official)source.Children.Add(Gap(Txt(site.baseUrl,12,Gray),0,3));
      source.ToolTip=official?null:site.baseUrl;
      preferSocket=Check("优先使用 WebSocket",official?cfg.officialWebSocket:site.webSocket);
      source.Children.Add(Gap(preferSocket,0,14));
      source.Children.Add(Gap(Paragraph("所有模型共用。握手失败后，60 秒内改用 HTTP。"),24,4));
      if(!official) {
        string note=site.compactEndpoint?"本站独立压缩接口使用 HTTP，普通对话仍可使用 WebSocket。":
          site.compactTarget=="auto"?"已选择「委托压缩，后续自动选择」。Relay 使用 HTTP 检查请求是否带有压缩摘要。":
          site.compactTarget=="compact"?"委托压缩使用 HTTP，普通对话仍可使用 WebSocket。":null;
        if(note!=null)source.Children.Add(Gap(Paragraph(note,Teal),24,4));
        if(site.imported)source.Children.Add(Gap(Paragraph("若 Codex 已禁用本站的 WebSocket，仍使用 HTTP。"),24,4));
      }
      Body.Children.Add(Box(source,White,16,12));

      var probe=new StackPanel();
      probe.Children.Add(Txt("测试 WebSocket",14,Ink,true));
      field=Field(new TextBox{Text=(official?cfg.officialModels:site.models).FirstOrDefault()??""});
      System.Windows.Automation.AutomationProperties.SetName(field,"测试模型 ID");
      probe.Children.Add(Gap(Txt("测试模型 ID（可选，仅本次使用）",13,Gray),0,10,0,6));
      test=Btn("测试连接",TestConnection,Mint,Teal,"pulse");
      probe.Children.Add(Pair(field,Gap(test,8)));
      probe.Children.Add(Gap(hint,0,8));
      Body.Children.Add(Gap(Box(probe,White,16,12),0,12));
      field.TextChanged+=(s,e)=>DescribeTest();
      DescribeTest();
      FormActions(Btn("保存连接",()=>DialogResult=true,Teal,White));
    }
    void DescribeTest() {
      string model=Model;
      bool disabled=site!=null && site.disabled;
      field.IsEnabled=!disabled;
      test.IsEnabled=!disabled && (model=="" || Site.ValidModel(model));
      if(disabled)TestHint("站点已停用。启用后可测试连接。");
      else if(!test.IsEnabled)TestHint("请检查模型 ID，或留空仅测试握手。",Red);
      else TestHint(model==""?"未填写模型 ID，仅测试握手。":"仅发送固定的预热指令，可能计费。不会发送对话或工具结果。");
    }
    void TestHint(string message,string color=Gray) {
      hint.Text=message;
      hint.Foreground=B(color);
    }
    async void TestConnection() {
      if(!test.IsEnabled)return;
      string model=Model;
      test.IsEnabled=false;
      field.IsReadOnly=true;
      TestHint("正在测试 WebSocket…");
      Probe result=null;
      try {
        result=await Task.Run(()=>Local.Parse<Probe>(Local.Run(settings.node,
          "--use-system-ca \"src\\discover.mjs\" --websocket",28,new {
            site=site==null?null:site.Worker(),proxy=Local.Proxy(),executable=site==null?settings.CodexPath():null,model
          })));
      } catch { /* Display only local messages, never raw provider errors. */ }
      field.IsReadOnly=false;
      test.IsEnabled=true;
      string time=result!=null && result.ms.HasValue?" · 握手 "+result.ms+" ms":"";
      string code=result!=null && result.code>=300?"（HTTP "+result.code+"）":"";
      switch(result==null?"":result.status) {
        case "supported":TestHint("支持 WebSocket，预热成功"+time,Teal);break;
        case "generated":TestHint("支持 WebSocket，但预热也会生成内容，可能计费。");break;
        case "handshake":TestHint((model==""?"握手成功，未发送预热请求":"握手成功，尚未确认预热支持")+time);break;
        case "unsupported":TestHint("握手被拒绝"+code+"，建议使用 HTTP。",Red);break;
        case "model":TestHint("握手成功，模型不可用或无权限。",Red);break;
        case "quota":TestHint("握手成功，额度不足，无法完成预热。",Red);break;
        case "auth":TestHint(site==null?"请检查 Codex 登录状态。":"访问被拒绝"+code+"，请检查密钥和权限。",Red);break;
        case "key":TestHint("密钥或站点关联不可用，请检查配置。",Red);break;
        case "disabled":TestHint("关联的 Codex 服务商已禁用 WebSocket，仍使用 HTTP。");break;
        case "timeout":TestHint("测试超时，请检查网络后重试。",Red);break;
        default:TestHint("未能确认支持情况"+code+"，请检查网络和配置。",Red);break;
      }
    }
  }
}
