using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;

namespace CodexRelay {
  // Build test controls on demand. Probes use only the saved endpoint and credentials.
  sealed class WebSocketOption : StackPanel {
    class Probe {public string status {get;set;} public int code {get;set;} public int? ms {get;set;}}
    readonly Site site;
    readonly Settings settings;
    readonly Button toggle;
    readonly TextBlock caption=Ui.Txt("",13,Ui.Teal,true);
    readonly CheckBox preference;
    bool previousChoice;
    StackPanel details;
    TextBox field;
    TextBlock hint;
    Button test;
    public bool Preferred {get{return preference.IsChecked==true;} set{preference.IsChecked=value;}}
    string Model {get{return field.Text.Trim();}}

    public WebSocketOption(Settings cfg,Site saved=null) {
      settings=cfg;
      site=saved;
      preference=Ui.Check(site==null?"官方订阅优先使用 WebSocket":"优先使用 WebSocket",
        site==null?cfg.officialWebSocket:site.webSocket);
      preference.ToolTip="所有模型共用。握手失败后，60 秒内改用 HTTP。"+
        (site!=null && site.imported?"\n若关联的 Codex 服务商已禁用 WebSocket，仍使用 HTTP。":"");
      toggle=Ui.Btn("",ToggleTest,"Transparent",Ui.Teal);
      toggle.Content=Ui.Row(Ui.Symbol("pulse",Ui.Teal,16),Ui.Gap(caption,5));
      toggle.Height=26;
      toggle.Padding=new Thickness(6,0,6,0);
      Children.Add(Ui.Pair(preference,toggle));
      SetDraft(false,false);
    }
    void Caption(string text) {
      caption.Text=text;
      System.Windows.Automation.AutomationProperties.SetName(toggle,text);
    }
    public void SetDraft(bool replaced,bool edited) {
      if(replaced && preference.IsEnabled) {
        previousChoice=Preferred;
        Preferred=false;
      } else if(!replaced && !preference.IsEnabled)Preferred=previousChoice;
      preference.IsEnabled=!replaced;
      bool available=site==null || (site.id!=null && !site.disabled && !replaced && !edited);
      if(!available && details!=null)details.Visibility=Visibility.Collapsed;
      toggle.IsEnabled=available;
      Caption(replaced?"新地址默认使用 HTTP":!available?"保存并启用后可测试":
        details!=null && details.Visibility==Visibility.Visible?"收起测试":"展开测试");
    }
    void ToggleTest() {
      if(!toggle.IsEnabled)return;
      if(details==null) {
        details=new StackPanel{Visibility=Visibility.Collapsed};
        field=Ui.Field(new TextBox{Text=(site==null?settings.officialModels:site.models).FirstOrDefault()??""});
        System.Windows.Automation.AutomationProperties.SetName(field,"测试模型 ID");
        hint=Ui.Paragraph("");
        test=Ui.Btn("测试连接",TestConnection,Ui.Mint,Ui.Teal,"pulse");
        details.Children.Add(Ui.Gap(Ui.Txt("测试模型 ID（可选，仅本次使用）",12,Ui.Gray),0,6,0,6));
        details.Children.Add(Ui.Pair(field,Ui.Gap(test,8)));
        details.Children.Add(Ui.Gap(hint,0,6));
        Children.Add(details);
        field.TextChanged+=(s,e)=>DescribeTest();
        DescribeTest();
      }
      bool show=details.Visibility!=Visibility.Visible;
      details.Visibility=show?Visibility.Visible:Visibility.Collapsed;
      Caption(show?"收起测试":"展开测试");
    }
    void DescribeTest() {
      string model=Model;
      test.IsEnabled=model=="" || Site.ValidModel(model);
      if(!test.IsEnabled)TestHint("请检查模型 ID，或留空仅测试握手。",Ui.Red);
      else TestHint(model==""?"未填写模型 ID，仅测试握手。":"仅发送固定的预热指令，可能计费。不会发送对话或工具结果。");
    }
    void TestHint(string message,string color=Ui.Gray) {
      hint.Text=message;
      hint.Foreground=Ui.B(color);
    }
    async void TestConnection() {
      if(!toggle.IsEnabled || !test.IsEnabled || details.Visibility!=Visibility.Visible)return;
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
      if(!toggle.IsEnabled || model!=Model){DescribeTest();return;}
      test.IsEnabled=true;
      string time=result!=null && result.ms.HasValue?" · 握手 "+result.ms+" ms":"";
      string code=result!=null && result.code>=300?"（HTTP "+result.code+"）":"";
      switch(result==null?"":result.status) {
        case "supported":TestHint("支持 WebSocket，预热成功"+time,Ui.Teal);break;
        case "generated":TestHint("支持 WebSocket，但预热也会生成内容，可能计费。");break;
        case "handshake":TestHint((model==""?"握手成功，未发送预热请求":"握手成功，尚未确认预热支持")+time);break;
        case "unsupported":TestHint("握手被拒绝"+code+"，建议使用 HTTP。",Ui.Red);break;
        case "model":TestHint("握手成功，模型不可用或无权限。",Ui.Red);break;
        case "quota":TestHint("握手成功，额度不足，无法完成预热。",Ui.Red);break;
        case "auth":TestHint(site==null?"请检查 Codex 登录状态。":"访问被拒绝"+code+"，请检查密钥和权限。",Ui.Red);break;
        case "key":TestHint("密钥或站点关联不可用，请检查配置。",Ui.Red);break;
        case "disabled":TestHint("关联的 Codex 服务商已禁用 WebSocket，仍使用 HTTP。");break;
        case "timeout":TestHint("测试超时，请检查网络后重试。",Ui.Red);break;
        default:TestHint("未能确认支持情况"+code+"，请检查网络和配置。",Ui.Red);break;
      }
    }
  }
}
