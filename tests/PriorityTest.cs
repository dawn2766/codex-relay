using System;
using System.Collections.Generic;
using System.Linq;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace CodexRelay {
  class PriorityTest {
    static void Check(bool ok,string name) {
      if(!ok)throw new Exception(name);
      Console.WriteLine("OK  "+name);
    }
    [STAThread] static int Main() {
      try {
        const string endpoint="https://north.example.org/v1";
        var original=new Site{baseUrl=endpoint};
        original.Protect("fixture");
        var changed=new Site{baseUrl=endpoint,envKey="RELAY_TEST_NEVER_SET_API_KEY"};
        Check(Editor.Credentials(changed,original,"")==null && String.IsNullOrEmpty(changed.secret) && changed.ReadKey()=="",
          "selecting an environment variable drops the old encrypted key");
        Check(Editor.Credentials(changed,original,"other")!=null,"two credential sources cannot be saved together");
        var same=new Site{baseUrl=endpoint,envKey=""};
        Check(Editor.Credentials(same,original,"")==null && same.ReadKey()=="fixture","empty password retains a saved key at the same endpoint");
        var moved=new Site{baseUrl="https://different.example.org/v1",envKey=""};
        Check(Editor.Credentials(moved,original,"")!=null && moved.ReadKey()=="","no secret reuse after an address change");
        Check(!Site.AllowedVariable("GITHUB_API_KEY") && !Site.AllowedVariable("OPENAI_API_KEY") &&
          !Site.AllowedVariable("PATH") && Site.AllowedVariable("NORTH_API_KEY"),"local and imported environment variable boundaries");
        var box=new StackPanel{Width=520};
        var view=new ScrollViewer{Content=box,Width=550,Height=230};
        var sites=new List<Site>{
          new Site{id="north",baseUrl="https://north.example.org/v1",envKey="NORTH_API_KEY"},
          new Site{id="orbit",baseUrl="https://orbit.example.org/v1",disabled=true},
          new Site{id="studio",baseUrl="https://studio.example.org/v1",imported=true}
        };
        var cfg=new Settings{prefix="/0123456789abcdef0123456789abcdef/codex",port=49165,mode="north",providers=sites};
        int writes=0;
        var list=new PriorityList(box,view,(from,to)=>{
          PriorityList.Reorder(sites,sites.Select(s=>s.id).ToArray(),from,to);
          Local.Atomic(Local.Config,Local.Serialize(cfg));
          writes++;
        });
        Action render=()=>{
          list.Clear();
          foreach(var site in sites)list.Add(site.id,Ui.Txt(site.id),Ui.IconButton("edit","Edit",()=>{}),true);
          view.Measure(new Size(550,230));
          view.Arrange(new Rect(0,0,550,230));view.UpdateLayout();
        };
        render();
        list.Begin(0,32);
        list.Finish(list.Preview(new Point(80,33)));
        Check(writes==0 && !list.Active,"a click is not a reorder");
        list.Begin(0,32);
        Check(list.Preview(new Point(80,157)) &&
          ((TranslateTransform)box.Children[1].RenderTransform).Y==-64 && writes==0,"live drag preview before drop");
        list.Finish(false);
        Check(writes==0 && ((TranslateTransform)box.Children[1].RenderTransform).Y==0,"cancel resets rows");
        list.Begin(0,32);
        list.Finish(list.Preview(new Point(-20,150)));
        Check(writes==0,"outside release cancels");
        list.Begin(0,32);
        list.Finish(list.Preview(new Point(80,162)));
        var saved=Local.Load();
        Check(writes==1 && saved.providers[2].id=="north" && saved.providers[0].disabled &&
          saved.providers[2].envKey=="NORTH_API_KEY" && saved.mode=="north",
          "move first to last once, persist and retain pinned mode + site properties");
        render();
        list.Begin(2,155);list.Finish(list.Preview(new Point(80,11)));
        Check(writes==2 && Local.Load().providers[0].id=="north","move last to first");
        bool mismatch=false;
        try{PriorityList.Reorder(sites,new[]{"obsolete"},0,1);}catch(InvalidOperationException){mismatch=true;}
        Check(mismatch && sites[0].id=="north","stale list rejected");
        list.Begin(0,30);list.Preview(new Point(80,98));list.Clear();
        Check(!list.Active && writes==2,"refresh cancels a stale gesture");
        return 0;
      } catch(Exception ex){Console.WriteLine(ex);return 1;}
    }
  }
}
