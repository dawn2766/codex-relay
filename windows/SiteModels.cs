using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;

namespace CodexRelay {
  // Keep edits local until Save. A refresh replaces only unselected IDs.
  sealed class SiteModels : Ui {
    class Choice {
      public string Id {get;set;}
      public bool Selected {get;set;}
    }
    class Reply {public string[] models {get;set;} public string error {get;set;}}
    class Probe {public string status {get;set;} public int code {get;set;} public int? ms {get;set;}}
    class NativeModel {public string slug {get;set;} public string visibility {get;set;}}
    class NativeCatalog {public NativeModel[] models {get;set;}}
    readonly List<Choice> choices=new List<Choice>();
    readonly TextBox field=Field(new TextBox());
    readonly TextBlock hint=Txt("",12,Gray),empty=Paragraph("");
    readonly CheckBox selectedOnly=Check("",false);
    readonly CheckBox preferSocket;
    readonly ComboBox compact;
    readonly TextBlock socketHint=Txt("",12,Gray);
    public bool WebSocket {get{return preferSocket.IsChecked==true;}}
    public bool CompactEndpoint {get{return compact!=null && compact.SelectedIndex==1;}}
    public string CompactTarget {get{return compact!=null && compact.SelectedIndex==2?"auto":null;}}
    readonly ListBox list=new ListBox{Height=224,BorderThickness=new Thickness(0),Background=B(White)};
    readonly Button add,fetch,test;
    readonly Site site;
    readonly Settings settings;
    string testModel;
    public string[] Result {get{return choices.Where(x=>x.Selected).Select(x=>x.Id).ToArray();}}

    // A virtualized list keeps large catalogues cheap. Bind selection to the
    // choice, independent of filtering, keyboard focus or container recycling.
    static readonly ControlTemplate Item=(ControlTemplate)XamlReader.Parse(@"
      <ControlTemplate TargetType='ListBoxItem' xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'>
        <Border Background='Transparent' Padding='10,0' Height='37' CornerRadius='6'>
          <CheckBox IsChecked='{Binding Selected, Mode=TwoWay}' Template='{DynamicResource ModelCheck}'
            Cursor='Hand' VerticalContentAlignment='Center' AutomationProperties.Name='{Binding Id}'>
            <TextBlock Text='{Binding Id}' ToolTip='{Binding Id}' TextTrimming='CharacterEllipsis'
                       FontSize='13' VerticalAlignment='Center'/>
          </CheckBox>
        </Border>
        <ControlTemplate.Triggers>
          <Trigger Property='IsMouseOver' Value='True'><Setter Property='Foreground' Value='#007B70'/></Trigger>
        </ControlTemplate.Triggers>
      </ControlTemplate>");

    public SiteModels(Site saved,Settings cfg):base(saved==null?"官方模型":"站点模型",550,true) {
      site=saved;
      bool official=site==null;
      settings=cfg;
      foreach(string id in (official?cfg.officialModels:site.models).Distinct())choices.Add(new Choice{Id=id,Selected=true});
      var identity=new StackPanel{ToolTip=official?null:site.baseUrl};
      identity.Children.Add(Txt(official?"ChatGPT 订阅":site.id,16,Ink,true));
      identity.Children.Add(Gap(Txt(official?"使用 Codex 当前登录的 OpenAI 账号":site.baseUrl,12,Gray),0,3));
      fetch=Btn("获取列表",LoadModels,Mint,Teal,"refresh");
      fetch.ToolTip=official?"读取 Codex 可见的官方模型":"使用该站点的密钥请求 "+site.baseUrl+"/models";
      fetch.IsEnabled=official || !site.disabled;
      Body.Children.Add(Box(Pair(Gap(identity,0,0,12),fetch),White,14,12));
      Body.Children.Add(Gap(Paragraph(official?
        "选择「官方 · 模型 ID」后，本对话只用订阅。额度耗尽也不切站。":
        "在 Codex 中指定「"+site.id+"」的模型时，优先于面板的「仅官方」等设置。本站请求单独计费。"),1,10));

      var entry=new Grid();
      var placeholder=Gap(Txt("筛选列表或输入完整模型 ID",13,Gray),11);
      placeholder.IsHitTestVisible=false;
      var clear=IconButton("close","清空输入",()=>{field.Clear();field.Focus();});
      clear.HorizontalAlignment=HorizontalAlignment.Right;
      clear.Visibility=Visibility.Collapsed;
      field.Padding=new Thickness(10,7,32,7);
      entry.Children.Add(field);entry.Children.Add(placeholder);entry.Children.Add(clear);
      System.Windows.Automation.AutomationProperties.SetName(field,"筛选列表或输入完整模型 ID");
      add=Btn("添加",Add,White,Teal,"plus");
      Body.Children.Add(Gap(Pair(entry,Gap(add,8)),0,14));
      field.TextChanged+=(s,e)=>{
        placeholder.Visibility=field.Text==""?Visibility.Visible:Visibility.Collapsed;
        clear.Visibility=field.Text==""?Visibility.Collapsed:Visibility.Visible;
        Filter();
      };
      field.KeyDown+=(s,e)=>{if(e.Key==Key.Enter){e.Handled=true;Add();}};
      hint.Text=fetch.IsEnabled?"勾选要显示的模型，或输入 ID 后按 Enter 添加。":"站点已停用。可手动编辑，启用后生效。";
      Body.Children.Add(Gap(hint,1,8,0,8));

      list.Resources.Add("ModelCheck",Inputs.Check);
      list.ItemContainerStyle=new Style(typeof(ListBoxItem)){
        Setters={new Setter(Control.TemplateProperty,Item),new Setter(FocusableProperty,false)}};
      ScrollViewer.SetHorizontalScrollBarVisibility(list,ScrollBarVisibility.Disabled);
      VirtualizingStackPanel.SetVirtualizationMode(list,VirtualizationMode.Recycling);
      list.ItemsSource=choices;
      list.AddHandler(CheckBox.ClickEvent,new RoutedEventHandler((s,e)=>{
        if(selectedOnly.IsChecked==true)Filter();else UpdateCount();
      }));
      var results=new Grid();
      results.Children.Add(list);
      empty.HorizontalAlignment=HorizontalAlignment.Center;
      empty.IsHitTestVisible=false;
      results.Children.Add(empty);
      Body.Children.Add(Box(results,White,5,12));
      preferSocket=Check("优先使用 WebSocket",official?cfg.officialWebSocket:site.webSocket);
      preferSocket.ToolTip=official?"适用于发往官方订阅的推理请求。":
        "适用于发往该站的推理请求。若关联的 Codex 服务商已禁用 WebSocket，仍使用 HTTP。";
      test=Btn("测试连接",TestConnection,Mint,Teal,"pulse");
      test.IsEnabled=fetch.IsEnabled;
      var transport=new StackPanel();
      transport.Children.Add(preferSocket);
      transport.Children.Add(Gap(Txt("默认使用 HTTP。WebSocket 握手失败时回退 HTTP。",12,Gray),24,4));
      Body.Children.Add(Gap(Pair(transport,test),1,14));
      Body.Children.Add(Gap(socketHint,25,4));
      if(!official) {
        compact=new ComboBox{Width=208,Height=32,FontSize=13,Padding=new Thickness(9,3,8,3),
          VerticalContentAlignment=VerticalAlignment.Center,Background=B(White),BorderBrush=B(Soft),
          ItemsSource=new[]{"原生压缩","独立压缩接口","压缩后自动接续"}};
        System.Windows.Automation.AutomationProperties.SetName(compact,"上下文压缩");
        Body.Children.Add(Gap(Pair(Txt("上下文压缩",13,Ink,true),compact),1,10));
        var note=Paragraph("");
        note.TextTrimming=TextTrimming.None;
        Body.Children.Add(Gap(note,1,5));
        compact.SelectionChanged+=(s,e)=>{
          note.Text=CompactTarget=="auto"?
            "固定本站或指定本站模型时使用 HTTP。触发压缩或已有压缩项时，历史和后续请求按「自动选择」发送，遵守预留设置，备用站点可能计费。可在 Codex 模型列表选「仅本站」切回。":
            CompactEndpoint?"使用本站 /responses/compact。请先确认该模型支持独立压缩接口。":
            "由本站按 Codex 原生方式压缩。";
        };
        compact.SelectedIndex=site.compactEndpoint?1:site.compactTarget=="auto"?2:0;
        list.Height=160;
      }
      Body.Children.Add(Gap(Paragraph("可单独保存连接设置。模型在 Codex 刷新列表后显示。"),1,10));
      selectedOnly.Click+=(s,e)=>Filter();
      FormActions(Btn("保存模型",()=>DialogResult=true,Teal,White),selectedOnly);
      Filter();
    }
    void UpdateCount() {
      string label="只看已选（"+choices.Count(x=>x.Selected)+"）";
      ((TextBlock)selectedOnly.Content).Text=label;
      System.Windows.Automation.AutomationProperties.SetName(selectedOnly,label);
      string id=field.Text.Trim();
      add.IsEnabled=Site.ValidModel(id) && !choices.Any(x=>x.Selected && x.Id==id);
      var target=choices.FirstOrDefault(x=>x.Selected)??choices.FirstOrDefault();
      string model=target==null?"":target.Id;
      if(testModel==model)return;
      testModel=model;
      test.ToolTip=site!=null && site.disabled?"启用该站点后可测试连接。":
        model==""?"仅测试 WebSocket 握手。获取列表或添加模型后可测试预热。":
        "使用首个已选模型，无勾选时使用列表首项。只发送固定测试指令，可能计费。\n"+model;
      if(site!=null && site.disabled)TestHint("站点已停用，暂时无法测试。");
      else if(test.IsEnabled)DescribeTest();
    }
    void Filter() {
      string query=field.Text.Trim();
      bool selected=selectedOnly.IsChecked==true;
      list.Items.Filter=item=>(!selected || ((Choice)item).Selected) &&
        ((Choice)item).Id.IndexOf(query,StringComparison.OrdinalIgnoreCase)>=0;
      empty.Visibility=list.Items.IsEmpty?Visibility.Visible:Visibility.Collapsed;
      empty.Text=selected?"没有匹配的已选模型，取消「只看已选」可查看全部。":
        query==""?(site!=null && site.disabled?"可输入模型 ID 手动添加。":"暂无模型，点击「获取列表」或手动添加。"):
        Site.ValidModel(query)?"列表中没有此 ID，按 Enter 手动添加。":"请检查模型 ID，最多 160 位，支持字母、数字和 . _ : / @ + ~ [ ] -";
      UpdateCount();
    }
    void Add() {
      if(!add.IsEnabled)return;
      string id=field.Text.Trim();
      var choice=choices.FirstOrDefault(x=>x.Id==id);
      if(choice!=null)choices.Remove(choice);
      choices.Insert(0,new Choice{Id=id,Selected=true});
      field.Clear();
      list.ScrollIntoView(choices[0]);
      field.Focus();
    }
    internal void ShowModels(string[] ids) {
      choices.RemoveAll(x=>!x.Selected);
      var existing=new HashSet<string>(Result);
      foreach(var id in ids)if(existing.Add(id))choices.Add(new Choice{Id=id});
      hint.Text=ids.Length==0?"未获取到可用的模型 ID，可手动添加。":
        "已获取 "+ids.Length+" 个模型，保留已勾选项。";
      hint.Foreground=B(Gray);
      Filter();
    }
    // Ask the installed client for its visible catalog, excluding Relay's own
    // entries. No ChatGPT credentials are read by this dialog.
    internal static string[] OfficialIds(string json) {
      return Local.Parse<NativeCatalog>(json).models
        .Where(m=>m!=null && m.visibility=="list" && Site.ValidModel(m.slug))
        .Select(m=>m.slug).Distinct().ToArray();
    }
    string Codex() {
      return System.IO.File.Exists(settings.executable)?settings.executable:Local.FindCodex();
    }
    void DescribeTest() {
      TestHint(testModel==""?"未指定模型，仅测试握手。":"测试不发送对话，可能计费");
    }
    void TestHint(string message,string color=Gray) {
      socketHint.Text=message+(testModel==""?"":" · "+testModel);
      socketHint.Foreground=B(color);
      socketHint.ToolTip=socketHint.Text;
    }
    async void TestConnection() {
      string model=testModel;
      test.IsEnabled=false;
      TestHint("正在测试 WebSocket…");
      Probe result=null;
      try {
        result=await Task.Run(()=>Local.Parse<Probe>(Local.Run(settings.node,
          "--use-system-ca \"src\\discover.mjs\" --websocket",28,new {
            site=site==null?null:site.Worker(),proxy=Local.Proxy(),executable=site==null?Codex():null,model
          })));
      } catch { /* Display only local messages, never raw provider errors. */ }
      test.IsEnabled=true;
      if(model!=testModel){DescribeTest();return;}
      string time=result!=null && result.ms.HasValue?" · 握手 "+result.ms+" ms":"";
      string code=result!=null && result.code>=300?"（HTTP "+result.code+"）":"";
      switch(result==null?"":result.status) {
        case "supported":TestHint("支持 WebSocket，预热成功"+time,Teal);break;
        case "generated":TestHint("支持 WebSocket，但预热也会生成内容，可能计费。");break;
        case "handshake":TestHint("握手成功，尚未确认预热支持"+time);break;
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
    Reply Query() {
      if(site==null) {
        return new Reply{models=OfficialIds(Local.Run(Codex(),"debug models",15))};
      }
      return Local.Parse<Reply>(Local.Run(settings.node,"--use-system-ca \"src\\discover.mjs\" --models",13,
        new {site=site.Worker(),proxy=Local.Proxy()}));
    }
    async void LoadModels() {
      fetch.IsEnabled=false;
      hint.Text="正在获取模型列表…";hint.Foreground=B(Gray);
      try {
        var data=await Task.Run((Func<Reply>)Query);
        if(data.models!=null){selectedOnly.IsChecked=false;ShowModels(data.models);return;}
        hint.Text=data.error=="key"?"密钥或站点关联不可用，请检查配置。仍可手动添加。":
          data.error=="auth"?"站点拒绝访问，请检查密钥权限。仍可手动添加。":"站点未提供可用的 /models 列表，请手动添加。";
        hint.Foreground=B(Red);
      } catch {
        hint.Text=site==null?"未能读取官方列表，请检查 Codex 登录，或手动添加。":
          "未能读取列表，请检查地址和网络，或手动添加。";
        hint.Foreground=B(Red);
      } finally {fetch.IsEnabled=true;}
    }
  }
}
