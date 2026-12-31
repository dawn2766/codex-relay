using System;
using System.Collections.Generic;
using System.Linq;
using System.Windows;
using System.Windows.Controls;

namespace CodexRelay {
  class ReserveDialog : Ui {
    public int FiveHour,Week;
    public bool Strict,Alerts,CodexIm;
    static Border Amount(TextBox input,string label,string color) {
      var stack=new StackPanel();
      stack.Children.Add(Row(new Border{Width=7,Height=7,CornerRadius=new CornerRadius(4),Background=B(color)},
        Gap(Txt(label,13,Ink,true),7)));
      System.Windows.Automation.AutomationProperties.SetName(input,label+"剩余百分比");
      input.Width=66;
      input.TextAlignment=TextAlignment.Center;
      input.FontWeight=FontWeights.SemiBold;
      input.FontSize=17;
      input.GotKeyboardFocus+=(s,e)=>input.SelectAll();
      stack.Children.Add(Gap(Row(Txt("剩余",13,Gray),Gap(input,10),Gap(Txt("%",15,Ink,true),7)),0,10));
      return Box(stack,White,14,12);
    }
    static bool ReadAmount(TextBox input,out int value) {
      bool valid=Int32.TryParse(input.Text.Trim(),System.Globalization.NumberStyles.None,
        System.Globalization.CultureInfo.InvariantCulture,out value) && value<=99;
      input.BorderBrush=B(valid?"#CED8E3":Red);
      return valid;
    }
    public ReserveDialog(Settings config):base("预留与提醒",510,true) {
      Body.Children.Add(Paragraph("「自动选择」下，任一额度降至预留值，下次推理就尝试付费站点。两项均高于预留值后切回官方。"));
      var five=Field(new TextBox{Text=config.fiveHourReserve.ToString()});
      var week=Field(new TextBox{Text=config.weekReserve.ToString()});
      var amounts=new System.Windows.Controls.Primitives.UniformGrid{Columns=2};
      amounts.Children.Add(Gap(Amount(five,"5 小时额度",Teal),0,0,5));
      amounts.Children.Add(Gap(Amount(week,"每周额度","#DE8734"),5));
      Body.Children.Add(Gap(amounts,0,13));
      var hint=Paragraph("");
      Body.Children.Add(Gap(hint,0,8));
      var alerts=Check("达到预留值或额度耗尽时发送 Windows 通知",config.quotaAlerts);
      var strict=Check("达到预留值且无站点可自动切换时，暂停推理",config.strictReserve);
      var options=new StackPanel();
      options.Children.Add(alerts);
      options.Children.Add(Gap(Separator(),0,12,0,12));
      options.Children.Add(strict);
      options.Children.Add(Gap(Paragraph("自动切换会跳过「仅手动」站点。未勾选时继续使用订阅。"),24,4));
      var im=Check("让 Codex IM 使用面板所选的推理方式",config.codexIm);
      im.ToolTip="仅适用于本机 Codex 引擎。";
      options.Children.Add(Gap(Separator(),0,12,0,12));
      options.Children.Add(im);
      options.Children.Add(Gap(Paragraph("备用站点可能收到 IM 对话、附件和工具结果，并单独计费。"),24,4));
      options.Children.Add(Gap(Paragraph("退出桌面端后仍需切站，请关闭「跟随 Codex」。"),24,4));
      Body.Children.Add(Gap(Box(options,White,14,12),0,13));
      Body.Children.Add(Gap(Paragraph("运行中的任务仍可能用完额度。避免付费请选「仅官方」和普通模型。"),0,12));
      var save=Btn("保存",()=>{
        Strict=strict.IsChecked==true;
        Alerts=alerts.IsChecked==true;
        CodexIm=im.IsChecked==true;
        DialogResult=true;
      },Teal,White);
      // Validate the entire paste. A two-character limit would turn 100 into 10.
      Action validate=()=>{
        bool valid=ReadAmount(five,out FiveHour) & ReadAmount(week,out Week);
        save.IsEnabled=valid;
        hint.Text=valid?"可填 0–99。填 0 只关闭提前切换，额度耗尽时仍会尝试切站。":"请为两项额度分别填写 0–99 的整数。";
        hint.Foreground=B(valid?Gray:Red);
      };
      five.TextChanged+=(s,e)=>validate();
      week.TextChanged+=(s,e)=>validate();
      validate();
      FormActions(save,Btn("恢复默认",()=>{
        five.Text=Settings.DefaultFiveHour.ToString();week.Text=Settings.DefaultWeek.ToString();
        strict.IsChecked=false;alerts.IsChecked=true;im.IsChecked=false;
      },"Transparent",Gray,"refresh"));
    }
  }
  class ImportDialog : Ui {
    public readonly List<Site> Selected=new List<Site>();
    readonly List<Tuple<Site,CheckBox>> choices=new List<Tuple<Site,CheckBox>>();
    public static CheckBox Exclusion(Site site,CheckBox selected) {
      var option=AutoOption(selected,site.excludeFromAuto);
      option.ToolTip="仍可固定此站点或在 Codex 选择该站模型。";
      System.Windows.Automation.AutomationProperties.SetName(option,site.id+" 不参与自动选择");
      option.Checked+=(s,e)=>site.excludeFromAuto=true;
      option.Unchecked+=(s,e)=>site.excludeFromAuto=false;
      return Gap(option,24,7);
    }
    public ImportDialog(Discovery data,List<Site> existing):base("从 Codex 导入",570,true) {
      Body.Children.Add(Paragraph("仅勾选可信站点。站点可能收到完整对话和工具结果，并单独计费。"));
      var entries=new StackPanel();
      foreach(var p in data.sites) {
        var before=existing.FirstOrDefault(x=>String.Equals(p.id,x.id,StringComparison.OrdinalIgnoreCase));
        bool linked=p.Matches(before) && before.imported && !before.disabled;
        var check=Check(p.id,false);
        check.IsEnabled=!linked;
        var box=new StackPanel();
        string action=linked?"已关联":before!=null?"替换原配置":p.Source();
        bool missing=action=="缺少密钥";
        box.Children.Add(Pair(check,Pill(action,linked?Gray:missing?Red:Teal,linked?Pale:missing?"#FFF1E6":Mint)));
        box.Children.Add(Gap(Paragraph(p.baseUrl),24,5));
        string auth=p.inline?"引用 Codex 配置中的独立令牌":"环境变量  "+p.envKey;
        box.Children.Add(Gap(Txt(auth,12,Gray),24,3));
        if(before!=null && before.baseUrl!=p.baseUrl)box.Children.Add(Gap(Paragraph("原地址  "+before.baseUrl,Red),24,3));
        if(before!=null && before.excludeFromAuto)box.Children.Add(Gap(Paragraph("保留「不参与自动选择」，可在站点编辑中更改。"),24,7));
        else if(!linked)box.Children.Add(Exclusion(p,check));
        entries.Children.Add(Gap(Box(box),0,10));
        choices.Add(Tuple.Create(p,check));
      }
      if(data.sites.Count==0)entries.Children.Add(Gap(Paragraph("没有发现支持导入的站点。可以返回后手动添加。"),0,14));
      Body.Children.Add(entries);
      if(data.omitted!=0) Body.Children.Add(Gap(Paragraph("已跳过 "+data.omitted+" 个使用官方登录、外部认证或不兼容接口的配置。"),0,10));
      var apply=Btn("关联所选站点",()=>{
        Selected.AddRange(choices.Where(x=>x.Item2.IsChecked==true).Select(x=>x.Item1));
        if(Selected.Any(p=>existing.Any(x=>String.Equals(x.id,p.id,StringComparison.OrdinalIgnoreCase))) &&
          MessageBox.Show(this,"替换同名站点的地址和密钥来源，并启用该站点？优先级不变。地址变更时将清空模型列表，恢复 HTTP 和默认压缩方式。",Title,MessageBoxButton.OKCancel,MessageBoxImage.Warning,MessageBoxResult.Cancel)!=MessageBoxResult.OK)
          {Selected.Clear();return;}
        DialogResult=true;
      },Teal,White);
      apply.IsEnabled=false;
      RoutedEventHandler changed=(s,e)=>apply.IsEnabled=choices.Any(x=>x.Item2.IsChecked==true);
      entries.AddHandler(CheckBox.CheckedEvent,changed);
      entries.AddHandler(CheckBox.UncheckedEvent,changed);
      FormActions(apply,cancel:"返回");
    }
    public static void Apply(List<Site> sites,List<Site> selection) {
      foreach(var p in selection) {
        int i=sites.FindIndex(x=>String.Equals(x.id,p.id,StringComparison.OrdinalIgnoreCase));
        if(i<0)sites.Add(p);
        else {
          p.excludeFromAuto|=sites[i].excludeFromAuto;
          if(sites[i].baseUrl==p.baseUrl)p.CopyModelSettings(sites[i]);
          sites[i]=p;
        }
      }
    }
  }
  class Editor : Ui {
    public Site Result;
    readonly CheckBox delegateCompact=Check("通过其他渠道压缩",false);
    readonly CheckBox continueAuto=Check("压缩后继续自动选择",false);
    readonly CheckBox standalone=Check("使用本站独立压缩接口",false);
    Expander LongConversations(Site old,TextBox address) {
      if(old!=null) {
        standalone.IsChecked=old.compactEndpoint;
        delegateCompact.IsChecked=!old.compactEndpoint && (old.compactTarget=="auto" || old.compactTarget=="compact");
        continueAuto.IsChecked=delegateCompact.IsChecked==true && old.compactTarget=="auto";
      }
      var summary=Txt("",13,Teal);
      var options=new StackPanel();
      options.Children.Add(delegateCompact);
      options.Children.Add(Gap(standalone,0,10));
      options.Children.Add(Gap(continueAuto,24,10));
      var note=Paragraph("");
      note.TextTrimming=TextTrimming.None;
      options.Children.Add(Gap(note,24,6));
      var section=new Expander{Header=Row(Txt("长对话",14,Ink,true),Gap(summary,12)),Content=Gap(options,3,12),
        HorizontalContentAlignment=HorizontalAlignment.Stretch};
      System.Windows.Automation.AutomationProperties.SetName(section,"长对话");
      Action update=()=>{
        bool delegated=delegateCompact.IsChecked==true,follow=continueAuto.IsChecked==true;
        bool replaced=old!=null && address.Text.Trim().TrimEnd('/')!=old.baseUrl;
        section.IsEnabled=!replaced;
        if(replaced)section.IsExpanded=false;
        standalone.Visibility=delegated?Visibility.Collapsed:Visibility.Visible;
        continueAuto.Visibility=delegated?Visibility.Visible:Visibility.Collapsed;
        summary.Text=replaced?"新地址默认由本站压缩，保存后可修改":
          delegated?(follow?"委托压缩，后续自动选择":"委托压缩，完成后回本站"):
          standalone.IsChecked==true?"本站独立压缩接口":"本站压缩";
        System.Windows.Automation.AutomationProperties.SetHelpText(section,summary.Text);
        note.Text=delegated?
          "所有模型共用。压缩时按预留设置将完整历史发给官方或备用站点，消耗订阅额度或按站计费。"+
          (follow?"即使指定本站，带压缩摘要的后续请求也按「自动选择」发送。":
            "固定本站或指定本站模型时，压缩后回本站。请确认本站能读取其他渠道的摘要。"):
          "所有模型共用。仅当本站要求使用 /responses/compact 时勾选独立接口。";
      };
      delegateCompact.Checked+=(s,e)=>standalone.IsChecked=false;
      delegateCompact.Unchecked+=(s,e)=>continueAuto.IsChecked=false;
      RoutedEventHandler changed=(s,e)=>update();
      options.AddHandler(CheckBox.CheckedEvent,changed);
      options.AddHandler(CheckBox.UncheckedEvent,changed);
      if(old!=null)address.TextChanged+=(s,e)=>update();
      update();
      return section;
    }
    static void Section(Panel group,string label,Control field,string hint,int gap=12) {
      System.Windows.Automation.AutomationProperties.SetName(field,label);
      System.Windows.Automation.AutomationProperties.SetHelpText(field,hint);
      var note=Txt(hint,12,Gray);
      note.HorizontalAlignment=HorizontalAlignment.Right;
      var title=new DockPanel();
      title.Children.Add(Gap(Txt(label,13,Ink,true),0,0,12));
      title.Children.Add(note);
      group.Children.Add(Gap(title,0,gap,0,6));
      group.Children.Add(field);
    }
    // A saved site has a single credential source. An empty password field
    // retains an existing secret only when its address and source are unchanged.
    public static string Credentials(Site site,Site original,string token) {
      var variable=site.envKey;
      if(token!="" && variable!="")return "环境变量和 API Key 只填一项。";
      string previous=String.IsNullOrEmpty(original.secret)?original.envKey??"":"";
      if(site.baseUrl==original.baseUrl && variable==previous && token=="") {
        site.inline=original.inline;
        site.imported=original.imported;
        if(!site.imported && variable=="")site.secret=original.secret;
      } else if(variable!="") {
        if(!Site.AllowedVariable(variable) || !variable.EndsWith("_API_KEY",StringComparison.OrdinalIgnoreCase))
          return "请使用以 _API_KEY 结尾的站点专用变量名，例如 SERVICE_API_KEY。";
        if(site.baseUrl!=original.baseUrl && String.Equals(variable,original.envKey,StringComparison.OrdinalIgnoreCase))
          return "地址已更改。请使用新的独立环境变量，或清空变量后重新输入密钥。";
      } else if(token!="") {
        if(!Site.ValidKey(token))return "密钥限 4096 个可见 ASCII 字符，不含空格。";
        try {site.Protect(token);}catch {return "无法加密保存密钥，请检查 Windows 账户或使用环境变量。";}
      }
      return !site.inline && String.IsNullOrEmpty(site.secret) && variable==""?"请填写环境变量名或独立 API Key。":null;
    }
    public Editor(Site old,List<Site> others,bool pinned=false):base(old==null?"添加备用站点":"编辑备用站点",550,true) {
      bool add=old==null;
      var original=old??new Site();
      var id=Field(new TextBox{Text=original.id??"",IsReadOnly=!add});
      var url=Field(new TextBox{Text=original.baseUrl??""});
      bool saved=!String.IsNullOrEmpty(original.secret);
      var env=Field(new TextBox{Text=saved?"":original.envKey??""});
      var key=Field(new PasswordBox());
      if(!add) {id.Background=B("#E9EFF5");id.Foreground=B(Gray);}
      Section(Body,"站点 ID",id,add?"1–32 位，支持英文字母、数字、下划线和短横线":"创建后不可更改",2);
      Section(Body,"HTTPS 根地址",url,"例如 https://api.example.com/v1，不含 /responses");
      var credentials=new StackPanel();
      credentials.Children.Add(Pair(Row(Symbol("key",Teal,19),Gap(Txt("密钥来源",15,Ink,true),7)),
        Txt(original.inline?"引用 Codex 中的令牌":saved?"已在本机加密保存":"二选一，推荐使用环境变量",12,Gray)));
      Section(credentials,"环境变量名",env,original.imported && !saved && !String.IsNullOrEmpty(original.envKey)?
        "沿用 Codex 配置":"以 _API_KEY 结尾，例如 SERVICE_API_KEY");
      Section(credentials,"独立 API Key",key,saved?"如需更换，请输入新密钥":"仅在本机加密保存");
      if(saved)credentials.Children.Add(Gap(Paragraph("地址不变时留空保留原密钥。改用环境变量将清除原密钥。"),0,9));
      if(original.imported)credentials.Children.Add(Gap(Paragraph("已关联 Codex。修改地址或凭据将解除关联。"),0,9));
      Body.Children.Add(Gap(Box(credentials,White,16,12),0,17));
      var enabled=Check("启用此站点",!original.disabled);
      var exclude=AutoOption(enabled,original.excludeFromAuto);
      Body.Children.Add(Gap(Row(enabled,Gap(exclude,28)),0,15));
      Body.Children.Add(Gap(Paragraph("不参与自动选择时，仍可固定此站点或在 Codex 选择该站模型。"),24,5));
      Body.Children.Add(Gap(Paragraph("请核对地址。该站单独计费，可能收到完整对话、代码和工具结果。"),24,4));
      if(add)Body.Children.Add(Gap(Paragraph("保存后，在「模型」中选择模型或测试 WebSocket。"),24,4));
      if(pinned)Body.Children.Add(Gap(Paragraph("当前固定使用此站点。停用或移除后将切换到「仅官方」。",Red),24,5));
      Body.Children.Add(Gap(Box(LongConversations(old,url),White,12,12),0,14));
      var save=Btn("保存站点",()=>{
        string name=id.Text.Trim(),endpoint=url.Text.Trim().TrimEnd('/'),variable=env.Text.Trim(),token=key.Password.Trim();
        if(!Site.ValidId(name)) {
          Warn("站点 ID 限 1–32 位英文字母、数字、下划线或短横线。请避开 auto、official、local、openai 和 chatgpt。");
          id.Focus();return;
        }
        if(others.Any(p=>p!=old && String.Equals(p.id,name,StringComparison.OrdinalIgnoreCase))) {
          Warn("站点 ID 已存在，请换一个名称。");id.Focus();return;
        }
        if(!Site.ValidEndpoint(endpoint)) {
          Warn("请填写 HTTPS 根地址，不含密钥、参数或 /responses。");url.Focus();return;
        }
        var site=new Site{id=name,baseUrl=endpoint,envKey=variable,disabled=enabled.IsChecked!=true,excludeFromAuto=exclude.IsChecked==true};
        var error=Credentials(site,original,token);
        if(error!=null){Warn(error);if(variable!="")env.Focus();else key.Focus();return;}
        if(add || site.baseUrl==original.baseUrl) {
          site.models=original.models;
          site.webSocket=original.webSocket;
          bool delegated=delegateCompact.IsChecked==true;
          site.compactEndpoint=!delegated && standalone.IsChecked==true;
          site.compactTarget=delegated?(continueAuto.IsChecked==true?"auto":"compact"):null;
        }
        else if((original.models.Length>0 || original.webSocket || original.compactEndpoint || original.compactTarget!=null) &&
          MessageBox.Show(this,"更换地址会清空该站模型列表，恢复 HTTP 和默认压缩方式。使用该站模型的旧对话需重新选模型。继续保存？",
          Title,MessageBoxButton.OKCancel,MessageBoxImage.Warning,MessageBoxResult.Cancel)!=MessageBoxResult.OK)return;
        Result=site;DialogResult=true;
      },Teal,White);
      FormActions(save,add?null:Btn("移除站点",()=>{
        if(MessageBox.Show(this,"从 Relay 移除「"+original.id+"」及本机保存的密钥？Codex 配置和环境变量将保留。",
          Title,MessageBoxButton.OKCancel,MessageBoxImage.Warning,MessageBoxResult.Cancel)==MessageBoxResult.OK)DialogResult=true;
      },"#FFF1EE",Red,"trash"));
    }
  }
}
