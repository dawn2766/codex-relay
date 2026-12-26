using System;
using System.Collections.Generic;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Threading;

namespace CodexRelay {
  // Every row has the same layout slot. During a drag only the transforms
  // change. Keep mouse capture, scrolling and the settings write independent.
  sealed class PriorityList {
    public const double Height=64;
    readonly StackPanel list;
    readonly ScrollViewer view;
    readonly Action<int,int> save;
    readonly List<Border> grips=new List<Border>();
    readonly List<TextBlock> ranks=new List<TextBlock>();
    readonly DispatcherTimer scroll=new DispatcherTimer{Interval=TimeSpan.FromMilliseconds(25)};
    int source=-1, target;
    double startY;
    bool moving;
    public bool Active {get{return source>=0;}}
    public PriorityList(StackPanel list,ScrollViewer view,Action<int,int> save) {
      this.list=list;this.view=view;this.save=save;
      list.Background=Brushes.Transparent;
      list.MouseMove+=(s,e)=>{
        if(!Active)return;
        if(e.LeftButton!=MouseButtonState.Pressed){Finish(false);return;}
        Preview(e.GetPosition(list));
        e.Handled=true;
      };
      list.MouseLeftButtonUp+=(s,e)=>{
        if(!Active)return;
        Finish(Preview(e.GetPosition(list)) && Inside(e.GetPosition(view)));
        e.Handled=true;
      };
      list.LostMouseCapture+=(s,e)=>{if(Active && !list.IsMouseCaptured)Finish(false);};
      scroll.Tick+=(s,e)=>{
        if(!Active || !moving || !list.IsMouseCaptured)return;
        Point p=Mouse.GetPosition(view);
        if(!Inside(p))return;
        double step=p.Y<38?-12:p.Y>view.ActualHeight-38?12:0;
        if(step!=0) {
          view.ScrollToVerticalOffset(view.VerticalOffset+step);
          Preview(Mouse.GetPosition(list));
        }
      };
    }
    bool Inside(Point p) {
      return p.X>=0 && p.X<view.ActualWidth && p.Y>=0 && p.Y<view.ActualHeight;
    }
    public void Clear() {
      Finish(false);
      grips.Clear();ranks.Clear();list.Children.Clear();
    }
    Border Row(int i){return (Border)list.Children[i];}
    public void Add(string id,FrameworkElement label,FrameworkElement actions,bool enabled) {
      int i=grips.Count;
      var grip=Ui.Symbol("drag",enabled?Ui.Gray:"#CBD5E1",18);
      var rank=Ui.Txt((i+1).ToString("00"),13,Ui.Gray,true);rank.Width=32;
      // Keep the hit target independent of the rank, text and empty row space.
      var handle=new Border{Width=28,Height=34,VerticalAlignment=VerticalAlignment.Center,Child=grip,
        Background=Brushes.Transparent,BorderThickness=new Thickness(1),CornerRadius=new CornerRadius(7),
        IsHitTestVisible=enabled,Focusable=enabled};
      var info=new DockPanel{ClipToBounds=true,VerticalAlignment=VerticalAlignment.Center};
      info.Children.Add(Ui.Gap(handle,0,0,6));
      info.Children.Add(rank);
      info.Children.Add(label);
      var row=new Border{Height=Height,Background=Brushes.Transparent,BorderThickness=new Thickness(1),
        BorderBrush=Brushes.Transparent,CornerRadius=new CornerRadius(10),RenderTransform=new TranslateTransform()};
      row.Child=Ui.Gap(Ui.Pair(info,actions),9,0,12);
      var cell=new Grid();
      if(i>0) {
        var line=Ui.Separator();line.VerticalAlignment=VerticalAlignment.Top;
        cell.Children.Add(Ui.Gap(line,16,0,16));
      }
      cell.Children.Add(row);
      var container=new Border{Child=cell,RenderTransform=new TranslateTransform()};
      list.Children.Add(container);
      ranks.Add(rank);grips.Add(handle);
      if(!enabled)return;
      handle.Cursor=Cursors.SizeNS;
      handle.ToolTip="拖动调整优先级，或按 Alt + ↑ / ↓";
      System.Windows.Automation.AutomationProperties.SetName(handle,"调整 "+id+" 的优先级");
      Action highlight=()=>{
        handle.Background=handle.IsKeyboardFocused?Ui.B(Ui.Mint):handle.IsMouseOver?Ui.B(Ui.Pale):Brushes.Transparent;
        handle.BorderBrush=handle.IsKeyboardFocused?Ui.B(Ui.Teal):Brushes.Transparent;
      };
      handle.MouseEnter+=(s,e)=>highlight();
      handle.MouseLeave+=(s,e)=>highlight();
      handle.IsKeyboardFocusedChanged+=(s,e)=>highlight();
      handle.MouseLeftButtonDown+=(s,e)=>{
        if(Active || grips.Count<2)return;
        var point=e.GetPosition(list);
        // Only keyboard navigation should leave a persistent focus ring.
        // A pointer drag can return to its start without rebuilding rows.
        if(grips.Any(g=>g.IsKeyboardFocused))Keyboard.ClearFocus();
        if(list.CaptureMouse()){Begin(i,point.Y);e.Handled=true;}
      };
      handle.KeyDown+=(s,e)=>{
        Key key=e.Key==Key.System?e.SystemKey:e.Key;
        if(Active || Keyboard.Modifiers!=ModifierKeys.Alt || (key!=Key.Up && key!=Key.Down))return;
        e.Handled=true;
        int j=i+(key==Key.Up?-1:1);
        if(j<0 || j>=grips.Count)return;
        save(i,j);
        if(j<grips.Count){grips[j].Focus();grips[j].BringIntoView();}
      };
    }
    Border Surface(int i) {
      var children=((Grid)Row(i).Child).Children;
      return (Border)children[children.Count-1];
    }
    internal void Begin(int index,double y) {
      if(Active || grips.Count<2 || index<0 || index>=grips.Count)return;
      source=target=index;startY=y;
    }
    internal bool Preview(Point p) {
      if(!Active)return false;
      double delta=p.Y-startY;
      if(!moving && Math.Abs(delta)<SystemParameters.MinimumVerticalDragDistance)return false;
      if(!moving) {
        moving=true;
        if(list.IsMouseCaptured)scroll.Start();
        var row=Surface(source);
        row.Background=Ui.B("#EBFBF7");row.BorderBrush=Ui.B("#37B7A1");
        row.Effect=new DropShadowEffect{BlurRadius=10,ShadowDepth=2,Color=Color.FromRgb(12,58,60),Opacity=.18};
        Panel.SetZIndex(Row(source),2);
        ranks[source].Foreground=Ui.B(Ui.Teal);
        list.ForceCursor=true;
      }
      bool inside=p.X>=0 && p.X<=list.ActualWidth && p.Y>=-8 && p.Y<=grips.Count*Height+8;
      list.Cursor=inside?Cursors.SizeNS:Cursors.No;
      ((TranslateTransform)Row(source).RenderTransform).Y=Math.Max(-source*Height,Math.Min((grips.Count-source-1)*Height,delta));
      int next=inside?Math.Max(0,Math.Min(grips.Count-1,source+(int)Math.Round(delta/Height,MidpointRounding.AwayFromZero))):source;
      if(next==target)return inside;
      target=next;
      for(int i=0;i<grips.Count;i++) {
        int slot=i==source?target:i>source && i<=target?i-1:i<source && i>=target?i+1:i;
        if(i!=source)((TranslateTransform)Row(i).RenderTransform).Y=(slot-i)*Height;
        ranks[i].Text=(slot+1).ToString("00");
      }
      return inside;
    }
    public bool Finish(bool commit) {
      if(!Active)return false;
      int from=source,to=target;
      bool changed=commit && moving && from!=to;
      source=-1;moving=false;scroll.Stop();
      if(list.IsMouseCaptured)list.ReleaseMouseCapture();
      list.ForceCursor=false;list.Cursor=null;
      var row=Surface(from);
      row.Background=row.BorderBrush=Brushes.Transparent;row.Effect=null;
      Panel.SetZIndex(Row(from),0);
      ranks[from].Foreground=Ui.B(Ui.Gray);
      for(int i=0;i<grips.Count;i++) {
        ((TranslateTransform)Row(i).RenderTransform).Y=0;
        ranks[i].Text=(i+1).ToString("00");
      }
      if(changed)save(from,to);
      return true;
    }
    public static void Reorder(List<Site> sites,string[] displayed,int from,int to) {
      if(!sites.Select(s=>s.id).SequenceEqual(displayed) || from<0 || from>=sites.Count || to<0 || to>=sites.Count)
        throw new InvalidOperationException("站点列表已变化，请重新排序。");
      var site=sites[from];sites.RemoveAt(from);sites.Insert(to,site);
    }
  }
}
