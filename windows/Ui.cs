using System;
using System.Collections.Generic;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Markup;
using System.Windows.Interop;
using System.Windows.Shell;

namespace CodexRelay {
  // Shared native WPF controls. All XAML and path geometry are app resources.
  class Ui : Window {
    public const string Ink="#15273B",Gray="#5B6E83",Teal="#007B70",Mint="#DCF7EF",Pale="#F4F7FA",
      Soft="#DFE6ED",White="#FFFFFF",Signal="#57E5C1",Amber="#FFB164",Red="#AF412D";
    static readonly Dictionary<string,Brush> brushes=new Dictionary<string,Brush>();
    static readonly Dictionary<string,Geometry> shapes=new Dictionary<string,Geometry>();
    static readonly BitmapImage mark=ReadMark();
    static BitmapImage ReadMark() {
      var image=new BitmapImage();
      using(var stream=Assembly.GetExecutingAssembly().GetManifestResourceStream("Mark.png")) {
        image.BeginInit();image.CacheOption=BitmapCacheOption.OnLoad;image.StreamSource=stream;image.EndInit();image.Freeze();
      }
      return image;
    }
    public static Brush B(string color) {
      Brush b;
      if(!brushes.TryGetValue(color,out b)) {
        b=(SolidColorBrush)new BrushConverter().ConvertFromString(color);
        b.Freeze();brushes[color]=b;
      }
      return b;
    }
    public static readonly FontFamily Sans=new FontFamily("Segoe UI, Microsoft YaHei UI");
    static readonly ControlTemplate ButtonTemplate=(ControlTemplate)XamlReader.Parse(@"
      <ControlTemplate TargetType='Button' xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
                       xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'>
        <Grid>
          <Border Background='{TemplateBinding Background}' CornerRadius='8'
            BorderBrush='{TemplateBinding BorderBrush}' BorderThickness='{TemplateBinding BorderThickness}'/>
          <Border x:Name='overlay' Background='#FF61758F' CornerRadius='8' Opacity='0'/>
          <ContentPresenter Margin='{TemplateBinding Padding}' HorizontalAlignment='{TemplateBinding HorizontalContentAlignment}' VerticalAlignment='Center'/>
        </Grid>
        <ControlTemplate.Triggers>
          <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='overlay' Property='Opacity' Value='0.10'/></Trigger>
          <Trigger Property='IsPressed' Value='True'><Setter TargetName='overlay' Property='Opacity' Value='0.19'/></Trigger>
          <Trigger Property='IsEnabled' Value='False'><Setter Property='Opacity' Value='0.62'/></Trigger>
        </ControlTemplate.Triggers>
      </ControlTemplate>");
    static readonly Dictionary<string,string> Paths=new Dictionary<string,string> {
      {"exit","M12,3 L12,11 M6.5,5.5 A8.5,8.5 0 1 0 17.5,5.5"},
      {"close","M6,6 L18,18 M6,18 L18,6"},{"min","M5,13 L19,13"},
      {"drag","M8,5 L8,5.6 M16,5 L16,5.6 M8,11.7 L8,12.3 M16,11.7 L16,12.3 M8,18.4 L8,19 M16,18.4 L16,19"},
      {"check","M4,12 L9,17 20,6"},{"plus","M12,5 L12,19 M5,12 L19,12"},
      {"refresh","M20,9 A8.4,8.4 0 1 0 20,16 M20,3 L20,9 14,9"},
      {"import","M12,3 L12,15 M7,10 L12,15 17,10 M4,15 L4,20 20,20 20,15"},
      {"update","M3,11 A9,9 0 0 1 19.8,7.5 L21,10 M21,4 L21,10 15,10 M21,13 A9,9 0 0 1 4.2,16.5 L3,14 M3,20 L3,14 9,14"},
      {"external","M14,4 L20,4 20,10 M20,4 L10,14 M10,5 L5,5 Q4,5 4,6 L4,19 Q4,20 5,20 L18,20 Q19,20 19,19 L19,14"},
      {"edit","M4,20 L9,19 21,7 17,3 5,15 Z M14,6 L18,10"},
      {"models","M2,7 L12,2 22,7 12,12 Z M2,12 L12,17 22,12 M2,17 L12,22 22,17"},
      {"trash","M3,6 H21 M9,6 V3 H15 V6 M5,6 L6,21 H18 L19,6 M10,10 V17 M14,10 V17"},
      {"key","M14,14 A6,6 0 1 0 10,10 L3,17 V21 H7 V18 H10 Z M16,8 H16.1"},
      {"auto","M4,8 L19,8 15,4 M20,16 L5,16 9,20"},
      {"shield","M12,3 L20,6 20,11 Q19,18 12,21 Q5,18 4,11 L4,6 Z M9,12 L11,14 15,10"},
      {"pin","M8,4 L16,4 15,11 19,15 5,15 9,11 Z M12,15 L12,21"},
      {"down","M6,9 L12,15 18,9"},
      {"pulse","M2,12 L7,12 10,4 14,20 17,12 22,12"},
      {"cycle","M4,11 A8.5,8.5 0 1 1 6,18 M4,5 L4,11 10,11 M12,8 L12,12 15,14"},
      {"time","M21,12 A9,9 0 1 0 3,12 A9,9 0 1 0 21,12 M12,7 L12,12 15,14"},
      {"gear","M4,7 L8,7 M12,7 L20,7 M4,17 L13,17 M17,17 L20,17 M12,7 A2,2 0 1 1 8,7 A2,2 0 1 1 12,7 M17,17 A2,2 0 1 1 13,17 A2,2 0 1 1 17,17"}
    };
    public readonly StackPanel Body=new StackPanel();
    protected readonly DockPanel Surface=new DockPanel{Background=B(Pale)};
    protected readonly ScrollViewer Scroller;
    protected virtual bool CancelGesture(){return false;}
    public readonly Grid Header;
    public readonly TextBlock Heading;
    protected readonly StackPanel Tools=Row();
    public Ui(string title,double width,bool small=false) {
      Title=title;
      FontFamily=Sans;FontSize=14;Foreground=B(Ink);
      Width=width;
      MaxWidth=Math.Max(320,SystemParameters.WorkArea.Width-16);
      MaxHeight=Math.Max(350,SystemParameters.WorkArea.Height-24);
      SizeToContent=SizeToContent.Height;
      WindowStartupLocation=WindowStartupLocation.CenterScreen;
      WindowStyle=WindowStyle.None;
      ResizeMode=ResizeMode.CanMinimize;
      Background=B(Pale);
      var chrome=new WindowChrome{ResizeBorderThickness=new Thickness(0),CornerRadius=new CornerRadius(12),
        GlassFrameThickness=new Thickness(0),UseAeroCaptionButtons=false};
      WindowChrome.SetWindowChrome(this,chrome);
      UseLayoutRounding=true;
      TextOptions.SetTextFormattingMode(this,TextFormattingMode.Ideal);
      RenderOptions.SetBitmapScalingMode(this,BitmapScalingMode.HighQuality);
      Icon=mark;
      if(!small)SourceInitialized+=(s,e)=>{
        var release=ShellIcons.SetWindow(new WindowInteropHelper(this).Handle);
        Closed+=(o,a)=>release();
      };
      var head=Row();
      if(!small)head.Children.Add(Gap(new Image{Source=mark,Width=34,Height=34},0,0,10,0));
      Heading=Txt(title,small?18:20,Ink,true);
      head.Children.Add(Heading);
      if(!small) head.Children.Add(Gap(Txt("v"+Local.Version,11,Gray),9,3,0,0));
      if(!small) Tools.Children.Add(IconButton("min","最小化",()=>WindowState=WindowState.Minimized));
      Tools.Children.Add(IconButton("close","关闭",Close));
      Header=Gap(Pair(head,Tools),22,small?16:15,14,small?12:15);
      // Give Windows the entire title strip, including the outer margins.
      // Keep header buttons as ordinary WPF controls.
      WindowChrome.SetIsHitTestVisibleInChrome(Tools,true);
      Header.SizeChanged+=(s,e)=>chrome.CaptionHeight=Header.Margin.Top+e.NewSize.Height+Header.Margin.Bottom;
      DockPanel.SetDock(Header,Dock.Top);
      Surface.Children.Add(Header);
      Gap(Body,22,0,22,17);
      Scroller=new ScrollViewer{Content=Body,VerticalScrollBarVisibility=ScrollBarVisibility.Auto,
            HorizontalScrollBarVisibility=ScrollBarVisibility.Disabled,Focusable=false};
      Surface.Children.Add(Scroller);
      Content=Surface;
      PreviewKeyDown+=(s,e)=>{if(e.Key==Key.Escape){e.Handled=true;if(!CancelGesture())Close();}};
      SourceInitialized+=(s,e)=>{
        var hwnd=new WindowInteropHelper(this).Handle;
        int round=2;
        DwmSetWindowAttribute(hwnd,33,ref round,4);
      };
    }
    [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd,int attr,ref int value,int size);
    public static T Gap<T>(T c,double l=0,double t=0,double r=0,double b=0) where T:FrameworkElement {
      c.Margin=new Thickness(l,t,r,b);return c;
    }
    public static TextBlock Txt(string text,double size=14,string color=Ink,bool bold=false) {
      return new TextBlock{Text=text,FontSize=size,Foreground=B(color),FontWeight=bold?FontWeights.SemiBold:FontWeights.Normal,
        TextTrimming=TextTrimming.CharacterEllipsis,VerticalAlignment=VerticalAlignment.Center};
    }
    public static TextBlock Paragraph(string text,string color=Gray) {
      var p=Txt(text,13,color);
      p.TextWrapping=TextWrapping.Wrap;p.LineHeight=21;return p;
    }
    public static StackPanel Row(params UIElement[] children) {
      var row=new StackPanel{Orientation=Orientation.Horizontal,VerticalAlignment=VerticalAlignment.Center};
      foreach(var child in children)row.Children.Add(child);
      return row;
    }
    public static Grid Pair(FrameworkElement left,FrameworkElement right) {
      var g=new Grid();
      g.ColumnDefinitions.Add(new ColumnDefinition());
      g.ColumnDefinitions.Add(new ColumnDefinition{Width=GridLength.Auto});
      Grid.SetColumn(right,1);
      g.Children.Add(left);g.Children.Add(right);return g;
    }
    public static Border Box(UIElement child,string bg=White,int pad=16,int radius=14,string edge=Soft) {
      return new Border{Background=B(bg),Child=child,Padding=new Thickness(pad),CornerRadius=new CornerRadius(radius),
        BorderBrush=B(edge),BorderThickness=new Thickness(bg==edge?0:1)};
    }
    public static Border Pill(string value,string color=Teal,string bg=Mint) {
      var c=Box(Txt(value,12,color,true),bg,0,12,bg);
      c.Padding=new Thickness(10,4,10,4);c.VerticalAlignment=VerticalAlignment.Center;return c;
    }
    public static Viewbox Symbol(string key,string color=Gray,double size=17) {
      var canvas=new Canvas{Width=24,Height=24};
      Geometry shape;
      if(!shapes.TryGetValue(key,out shape)) {
        shape=Geometry.Parse(Paths[key]);shape.Freeze();shapes[key]=shape;
      }
      canvas.Children.Add(new System.Windows.Shapes.Path{Data=shape,Stroke=B(color),StrokeThickness=key=="drag"?3.5:1.85,
        StrokeStartLineCap=PenLineCap.Round,StrokeEndLineCap=PenLineCap.Round,StrokeLineJoin=PenLineJoin.Round});
      return new Viewbox{Width=size,Height=size,Child=canvas,VerticalAlignment=VerticalAlignment.Center};
    }
    public static Button Btn(string label,Action click,string bg=White,string color=Ink,string icon=null) {
      var row=Row();
      if(icon!=null)row.Children.Add(Gap(Symbol(icon,color),0,0,label==""?0:6,0));
      if(label!="")row.Children.Add(Txt(label,13,color,true));
      var b=new Button{Template=ButtonTemplate,Content=row,Height=34,HorizontalContentAlignment=HorizontalAlignment.Center,Padding=new Thickness(12,0,12,0),Background=B(bg),
         BorderBrush=B(Soft),BorderThickness=new Thickness(bg==White?1:0),Cursor=Cursors.Hand,VerticalAlignment=VerticalAlignment.Center};
      b.Click+=(s,e)=>click();
      System.Windows.Automation.AutomationProperties.SetName(b,label);
      return b;
    }
    public static Button IconButton(string key,string tip,Action click,string color=Gray) {
      var b=Btn("",click,"Transparent",color,key);
      b.ToolTip=tip;b.Width=32;b.Height=32;b.Padding=new Thickness(0);
      System.Windows.Automation.AutomationProperties.SetName(b,tip);
      return b;
    }
    public static Border Separator() {return new Border{Height=1,Background=B(Soft)};}
    // Dock below the scroll area. Only the button itself should be clickable
    // in the flexible column between the two groups of actions.
    protected void Footer(FrameworkElement actions,FrameworkElement left=null) {
      actions.HorizontalAlignment=HorizontalAlignment.Right;
      if(left!=null)left.HorizontalAlignment=HorizontalAlignment.Left;
      var bar=new Border{Background=B(White),BorderBrush=B(Soft),BorderThickness=new Thickness(0,1,0,0),
        Padding=new Thickness(22,13,22,14),Child=left==null?actions:Pair(left,actions)};
      DockPanel.SetDock(bar,Dock.Bottom);
      Surface.Children.Insert(Surface.Children.IndexOf(Scroller),bar);
      // DockPanel lays out its fill child last. Tab through the form first.
      KeyboardNavigation.SetTabNavigation(Scroller,KeyboardNavigationMode.Local);
      KeyboardNavigation.SetTabIndex(Scroller,0);
    }
    protected Button BackButton(string label) {
      var back=Btn(label,Close);
      back.MinWidth=72;
      return back;
    }
    protected void FormActions(Button submit,FrameworkElement left=null,string cancel="取消") {
      submit.MinWidth=88;
      Footer(Row(BackButton(cancel),Gap(submit,10)),left);
    }
    public static CheckBox Check(string label,bool value) {
      var text=Txt(label,13,Ink,true);
      text.TextWrapping=TextWrapping.Wrap;
      var check=new CheckBox{Template=Inputs.Check,Content=text,IsChecked=value,HorizontalAlignment=HorizontalAlignment.Left,
        VerticalAlignment=VerticalAlignment.Center,Cursor=Cursors.Hand};
      System.Windows.Automation.AutomationProperties.SetName(check,label);
      return check;
    }
    protected static CheckBox AutoOption(CheckBox enabled,bool excluded) {
      var option=Check("不参与自动选择",excluded);
      option.SetBinding(IsEnabledProperty,new System.Windows.Data.Binding("IsChecked"){Source=enabled});
      return option;
    }
    protected static class Inputs {
      public static readonly ControlTemplate Check=(ControlTemplate)XamlReader.Parse(@"
        <ControlTemplate TargetType='CheckBox' xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
                         xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'>
          <DockPanel Background='Transparent'>
            <Border x:Name='box' Width='16' Height='16' Margin='0,0,8,0' CornerRadius='4'
                    Background='White' BorderBrush='#91A3B5' BorderThickness='1'>
              <Path x:Name='tick' Data='M2.6,7 L5.8,10.1 11.5,4' Stroke='White' Visibility='Hidden'
                    StrokeThickness='1.9' StrokeStartLineCap='Round' StrokeEndLineCap='Round' StrokeLineJoin='Round'/>
            </Border>
            <ContentPresenter VerticalAlignment='Center'/>
          </DockPanel>
          <ControlTemplate.Triggers>
            <Trigger Property='IsChecked' Value='True'>
              <Setter TargetName='box' Property='Background' Value='#007B70'/>
              <Setter TargetName='box' Property='BorderBrush' Value='#007B70'/>
              <Setter TargetName='tick' Property='Visibility' Value='Visible'/>
            </Trigger>
            <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='box' Property='BorderBrush' Value='#00534B'/></Trigger>
            <Trigger Property='IsEnabled' Value='False'><Setter Property='Opacity' Value='0.55'/></Trigger>
          </ControlTemplate.Triggers>
        </ControlTemplate>");
      public static readonly ControlTemplate Template=(ControlTemplate)XamlReader.Parse(@"
        <ControlTemplate TargetType='Control' xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
                         xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'>
          <Border x:Name='frame' Background='{TemplateBinding Background}' CornerRadius='8'
                  BorderBrush='{TemplateBinding BorderBrush}' BorderThickness='1'>
            <ScrollViewer x:Name='PART_ContentHost' Focusable='False' HorizontalScrollBarVisibility='Hidden'
                          VerticalScrollBarVisibility='Hidden'/>
          </Border>
          <ControlTemplate.Triggers>
            <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='frame' Property='BorderBrush' Value='#90ABB7'/></Trigger>
            <Trigger Property='IsKeyboardFocusWithin' Value='True'><Setter TargetName='frame' Property='BorderBrush' Value='#007B70'/></Trigger>
          </ControlTemplate.Triggers>
        </ControlTemplate>");
    }
    public static T Field<T>(T field) where T:Control {
      field.Template=Inputs.Template;
      field.Background=B(White);field.Padding=new Thickness(10,7,10,7);
      field.BorderBrush=B("#CED8E3");field.BorderThickness=new Thickness(1);
      field.FontSize=14;field.VerticalContentAlignment=VerticalAlignment.Center;
      return field;
    }
    public void Warn(string message) {MessageBox.Show(this,message,"Codex Relay",MessageBoxButton.OK,MessageBoxImage.Warning);}
    public static void Modal(Ui owner,Ui child) {
      child.Owner=owner;child.WindowStartupLocation=WindowStartupLocation.CenterOwner;
      child.ShowInTaskbar=false;child.ShowDialog();
    }
  }
}
