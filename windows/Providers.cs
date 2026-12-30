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
    public ReserveDialog(Settings config):base("预留与提醒",510,true) {
      Body.Children.Add(Paragraph("自动选择时，任一额度降到预留值，下一次推理就会使用备用站点，按该站费率计费。两项均恢复后，自动切回官方。"));
      var five=Field(new TextBox{Text=config.fiveHourReserve.ToString(),MaxLength=2});
      var week=Field(new TextBox{Text=config.weekReserve.ToString(),MaxLength=2});
      var amounts=new System.Windows.Controls.Primitives.UniformGrid{Columns=2};
      amounts.Children.Add(Gap(Amount(five,"5 小时额度",Teal),0,0,5));
      amounts.Children.Add(Gap(Amount(week,"每周额度","#DE8734"),5));
      Body.Children.Add(Gap(amounts,0,13));
      Body.Children.Add(Gap(Paragraph("可填 0–99。填 0 关闭该项的提前切换，耗尽时仍会切换。"),0,8));
      var alerts=Check("达到预留值或额度耗尽时，弹出 Windows 通知",config.quotaAlerts);
      var strict=Check("达到预留值却没有可用密钥时，暂停推理",config.strictReserve);
      var options=new StackPanel();
      options.Children.Add(alerts);
      options.Children.Add(Gap(Separator(),0,12,0,12));
      options.Children.Add(strict);
      options.Children.Add(Gap(Paragraph("不勾选时，缺少密钥会继续使用官方额度。"),24,4));
      var im=Check("让 Codex IM 使用面板所选的推理方式",config.codexIm);
      options.Children.Add(Gap(Separator(),0,12,0,12));
      options.Children.Add(im);
      options.Children.Add(Gap(Paragraph("自动切换或固定站点时，备用 API 会收到 IM 对话、附件内容和工具结果，按站点费率计费。仅适用于本机 Codex 引擎。"),24,4));
      options.Children.Add(Gap(Paragraph("要在退出桌面端后继续切站，请关闭主面板的「跟随 Codex」。"),24,4));
      Body.Children.Add(Gap(Box(options,White,14,12),0,13));
      Body.Children.Add(Gap(Paragraph("单次任务或其他设备仍可能用完额度。Codex 已拦截的消息无法转发。若不希望使用备用站点，请选「仅官方」并使用普通模型。"),0,12));
      var save=Btn("保存",()=>{
        if(!Int32.TryParse(five.Text,out FiveHour)||!Int32.TryParse(week.Text,out Week)||
          FiveHour<0||FiveHour>99||Week<0||Week>99){Warn("请填写 0 到 99 之间的整数。");return;}
        Strict=strict.IsChecked==true;
        Alerts=alerts.IsChecked==true;
        CodexIm=im.IsChecked==true;
        DialogResult=true;
      },Teal,White);
      FormActions(save,Btn("恢复默认",()=>{
        five.Text=Settings.DefaultFiveHour.ToString();week.Text=Settings.DefaultWeek.ToString();
        strict.IsChecked=false;alerts.IsChecked=true;im.IsChecked=false;
      },"Transparent",Gray,"refresh"));
    }
  }
  class ImportDialog : Ui {
    public readonly List<Site> Selected=new List<Site>();
    readonly List<Tuple<Site,CheckBox>> choices=new List<Tuple<Site,CheckBox>>();
    public ImportDialog(Discovery data,List<Site> existing):base("从 Codex 导入",570,true) {
      Body.Children.Add(Paragraph("请核对域名，只勾选可信站点。站点可能收到未经脱敏的对话和工具结果，并按量计费。"));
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
        entries.Children.Add(Gap(Box(box),0,10));
        choices.Add(Tuple.Create(p,check));
      }
      if(data.sites.Count==0)entries.Children.Add(Gap(Paragraph("没有发现支持导入的站点。可以返回后手动添加。"),0,14));
      Body.Children.Add(entries);
      if(data.omitted!=0) Body.Children.Add(Gap(Paragraph("已跳过 "+data.omitted+" 个使用官方登录、外部认证或不兼容接口的配置。"),0,10));
      var apply=Btn("关联所选站点",()=>{
        Selected.AddRange(choices.Where(x=>x.Item2.IsChecked==true).Select(x=>x.Item1));
        if(Selected.Any(p=>existing.Any(x=>String.Equals(x.id,p.id,StringComparison.OrdinalIgnoreCase))) &&
          MessageBox.Show(this,"同名站点原有的地址、凭据和停用状态将被替换，优先级保持不变。地址改变时会清空该站点的模型列表。确认继续？",Title,MessageBoxButton.OKCancel)!=MessageBoxResult.OK)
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
          if(sites[i].baseUrl==p.baseUrl){p.models=sites[i].models;p.webSocket=sites[i].webSocket;}
          sites[i]=p;
        }
      }
    }
  }
  class Editor : Ui {
    public Site Result;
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
      if(token!="" && variable!="")return "环境变量和 API Key 只能选择一种。请清空其中一项。";
      string previous=String.IsNullOrEmpty(original.secret)?original.envKey??"":"";
      if(site.baseUrl==original.baseUrl && variable==previous && token=="") {
        site.inline=original.inline;
        site.imported=original.imported;
        if(!site.imported && variable=="")site.secret=original.secret;
      } else if(variable!="") {
        if(!Site.AllowedVariable(variable) || !variable.EndsWith("_API_KEY",StringComparison.OrdinalIgnoreCase))
          return "请使用站点专用的变量名，例如 SERVICE_API_KEY。";
        if(site.baseUrl!=original.baseUrl && String.Equals(variable,original.envKey,StringComparison.OrdinalIgnoreCase))
          return "地址已更改。请使用新的独立环境变量，或清空变量后重新输入密钥。";
      } else if(token!="") {
        if(!Site.ValidKey(token))return "密钥不能包含空格或换行。";
        try {site.Protect(token);}catch {return "无法加密保存密钥，请检查 Windows 账户或使用环境变量。";}
      }
      return !site.inline && String.IsNullOrEmpty(site.secret) && variable==""?"请指定独立的环境变量或密钥。":null;
    }
    public Editor(Site old,List<Site> others,bool pinned=false):base(old==null?"添加备用站点":"编辑备用站点",550,true) {
      bool add=old==null;
      var original=old??new Site();
      var id=Field(new TextBox{Text=original.id??"",MaxLength=32,IsReadOnly=!add});
      var url=Field(new TextBox{Text=original.baseUrl??"",MaxLength=512});
      bool saved=!String.IsNullOrEmpty(original.secret);
      var env=Field(new TextBox{Text=saved?"":original.envKey??"",MaxLength=106});
      var key=Field(new PasswordBox{MaxLength=4096});
      if(!add) {id.Background=B("#E9EFF5");id.Foreground=B(Gray);}
      Section(Body,"站点 ID",id,add?"1–32 位，支持英文字母、数字、下划线和短横线":"创建后不可更改",2);
      Section(Body,"HTTPS 根地址",url,"例如 https://api.example.com/v1");
      var credentials=new StackPanel();
      credentials.Children.Add(Pair(Row(Symbol("key",Teal,19),Gap(Txt("密钥来源",15,Ink,true),7)),
        Txt(original.inline?"使用 Codex 中的独立令牌":saved?"已在本机加密保存":"二选一，推荐使用环境变量",12,Gray)));
      Section(credentials,"环境变量名",env,"例如 SERVICE_API_KEY");
      Section(credentials,"独立 API Key",key,saved?"如需更换，请输入新密钥":"仅在本机加密保存");
      if(saved)credentials.Children.Add(Gap(Paragraph("地址不变时，留空保留原密钥。改用环境变量会清除原密钥。"),0,9));
      if(original.imported)credentials.Children.Add(Gap(Paragraph("已关联 Codex。修改地址或凭据将解除关联。"),0,9));
      Body.Children.Add(Gap(Box(credentials,White,16,12),0,17));
      var enabled=Check("启用此站点",!original.disabled);
      Body.Children.Add(Gap(enabled,0,15));
      Body.Children.Add(Gap(Paragraph("该站单独计费，可能收到未经脱敏的对话、代码和工具结果。请核对地址。"),24,5));
      Body.Children.Add(Gap(Paragraph("保存后，可在站点右侧点击「模型」，让 Codex 列出指定模型。"),24,4));
      if(pinned)Body.Children.Add(Gap(Paragraph("当前固定使用此站点。停用或移除后将切换到「仅官方」。",Red),24,5));
      var save=Btn("保存站点",()=>{
        string name=id.Text.Trim(),endpoint=url.Text.Trim().TrimEnd('/'),variable=env.Text.Trim(),token=key.Password.Trim();
        var site=new Site{id=name,baseUrl=endpoint,envKey=variable,disabled=enabled.IsChecked!=true};
        if(!site.Valid() || others.Any(p=>p!=old && String.Equals(p.id,name,StringComparison.OrdinalIgnoreCase))) {
          Warn("站点 ID 只能包含英文字母、数字、下划线或短横线，不能重复。请填写有效的 HTTPS 根地址，不含密钥、参数或 /responses。");return;
        }
        var error=Credentials(site,original,token);
        if(error!=null){Warn(error);return;}
        if(site.baseUrl==original.baseUrl){site.models=original.models;site.webSocket=original.webSocket;}
        else if(original.models.Length>0 && MessageBox.Show(this,"更换地址会清空该站点的模型列表，旧对话需重新选择模型。继续保存？",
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
