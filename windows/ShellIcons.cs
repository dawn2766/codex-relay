using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;

namespace CodexRelay {
  // Keep Explorer's app identity independent of the path it cached for v1.
  static class ShellIcons {
    const string AppId="Dawn.CodexRelay.Desktop";
    public const string FileName="Relay.2.ico";

    [DllImport("shell32.dll",CharSet=CharSet.Unicode)]
    static extern int SetCurrentProcessExplicitAppUserModelID(string id);
    [DllImport("shell32.dll",CharSet=CharSet.Unicode)]
    static extern void SHChangeNotify(int change,uint flags,string item,IntPtr other);
    [DllImport("shell32.dll",CharSet=CharSet.Unicode,PreserveSig=false)]
    static extern void SHGetPropertyStoreFromParsingName(string file,IntPtr bind,uint flags,ref Guid iid,[MarshalAs(UnmanagedType.Interface)] out Store store);
    [StructLayout(LayoutKind.Sequential,Pack=4)] struct Key { public Guid fmtid; public uint id; }
    [StructLayout(LayoutKind.Explicit,Size=24)] struct Value {
      [FieldOffset(0)] public ushort type;
      [FieldOffset(8)] public IntPtr data;
    }
    [ComImport,Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface Store {
      void GetCount(out uint count);
      void GetAt(uint index,out Key key);
      void GetValue(ref Key key,out Value value);
      void SetValue(ref Key key,ref Value value);
      void Commit();
    }
    public static void Identify(){SetCurrentProcessExplicitAppUserModelID(AppId);}
    public static void Update(string path){SHChangeNotify(0x2000,5,path,IntPtr.Zero);}
    public static void Link(string file,bool launch) {
      var iid=typeof(Store).GUID;
      Store store;
      SHGetPropertyStoreFromParsingName(file,IntPtr.Zero,2,ref iid,out store);
      var key=new Key{fmtid=new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"),id=5};
      var data=new Value{type=31,data=Marshal.StringToCoTaskMemUni(launch?AppId+".Launch":AppId)};
      try {store.SetValue(ref key,ref data);store.Commit();}
      finally {Marshal.FreeCoTaskMem(data.data);Marshal.ReleaseComObject(store);}
      Update(file);
    }

    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern IntPtr LoadImage(IntPtr h,string path,uint type,int width,int height,uint flags);
    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h,uint message,IntPtr type,IntPtr icon);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    static IntPtr Load(int size) {
      return LoadImage(IntPtr.Zero,Path.Combine(Local.Root,FileName),1,size,size,0x10);
    }
    public static Icon Tray() {
      var handle=Load(GetSystemMetrics(49));
      if(handle==IntPtr.Zero)return Icon.ExtractAssociatedIcon(System.Windows.Forms.Application.ExecutablePath);
      try {using(var icon=Icon.FromHandle(handle))return (Icon)icon.Clone();}
      finally {DestroyIcon(handle);}
    }
    public static Action SetWindow(IntPtr handle) {
      IntPtr small=Load(GetSystemMetrics(49)),large=Load(GetSystemMetrics(11));
      if(small!=IntPtr.Zero)SendMessage(handle,0x80,IntPtr.Zero,small);
      if(large!=IntPtr.Zero)SendMessage(handle,0x80,new IntPtr(1),large);
      return ()=>{
        if(small!=IntPtr.Zero)DestroyIcon(small);
        if(large!=IntPtr.Zero)DestroyIcon(large);
      };
    }
  }
}
