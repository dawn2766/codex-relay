using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace CodexRelay {
  sealed class WorkerLink {
    public readonly string Name;
    public readonly int Id;
    public WorkerLink(string name,int id) {Name=name;Id=id;}
  }

  // The controller owns the one advertised loopback socket for its lifetime.
  // Payload bytes go to the current worker only, with bounded buffers.
  sealed class Gateway : IDisposable {
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool GetNamedPipeServerProcessId(SafePipeHandle handle,out uint id);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
    // .NET Framework sockets are inheritable by default. A child with
    // redirected stdio can otherwise keep a stopped TCP listener alive.
    static void KeepLocal(Socket socket) {
      const uint inherit=1;
      if(!SetHandleInformation(socket.Handle,inherit,0))
        throw new IOException("无法设置本机连接的进程隔离。");
    }
    readonly TcpListener listener;
    readonly Action wake;
    volatile bool closing;
    int active;
    // Only the controller thread changes targets. Cold arrivals share one
    // wake-up and resume as soon as the worker has acknowledged its pipe.
    sealed class Pending {
      public readonly TaskCompletionSource<bool> Ready=
        new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
      public int requested;
    }
    volatile Pending pending=new Pending();
    volatile WorkerLink target;
    public WorkerLink Target {
      get{return target;}
      set {
        if(value==null && target!=null && !closing)pending=new Pending();
        target=value;
        if(value!=null || closing)pending.Ready.TrySetResult(true);
      }
    }
    public int Connections {get{return Volatile.Read(ref active);}}
    public Gateway(int port,Action wakeWorker) {
      wake=wakeWorker;
      listener=new TcpListener(IPAddress.Loopback,port);
      listener.ExclusiveAddressUse=true;
      KeepLocal(listener.Server);
      listener.Start(128);
      Task.Run((Func<Task>)Accept);
    }
    async Task Accept() {
      while(!closing) {
        try {
          var socket=await listener.AcceptTcpClientAsync().ConfigureAwait(false);
          if(Interlocked.Increment(ref active)>96) {
            Interlocked.Decrement(ref active);
            socket.Close();
          } else Forward(socket);
          continue;
        } catch {if(closing)return;}
        await Task.Delay(250).ConfigureAwait(false);
      }
    }
    async void Forward(TcpClient client) {
      try {
        using(client) {
          KeepLocal(client.Client);
          client.NoDelay=true;
          var deadline=Stopwatch.StartNew();
          while(!closing && deadline.ElapsedMilliseconds<15000) {
            var start=pending;
            var target=Target;
            if(target==null) {
              if(Interlocked.Exchange(ref start.requested,1)==0)wake();
              var ready=start.Ready.Task;
              var remaining=Math.Max(1,15000-(int)deadline.ElapsedMilliseconds);
              if(await Task.WhenAny(ready,Task.Delay(remaining)).ConfigureAwait(false)!=ready)return;
              continue;
            }
            using(var pipe=new NamedPipeClientStream(".",target.Name,PipeDirection.InOut,
                   PipeOptions.Asynchronous,TokenImpersonationLevel.Identification)) {
              try {await pipe.ConnectAsync(400).ConfigureAwait(false);}
              catch(TimeoutException){continue;}
              uint pid;
              if(!GetNamedPipeServerProcessId(pipe.SafePipeHandle,out pid) || pid!=target.Id || target!=Target)continue;
              using(var network=client.GetStream()) {
                Task inbound=network.CopyToAsync(pipe,32768);
                Task outbound=pipe.CopyToAsync(network,32768);
                await Task.WhenAny(inbound,outbound).ConfigureAwait(false);
                // Cancelling a client stops an upstream stream. No replay.
                pipe.Dispose();
                network.Dispose();
                try {await Task.WhenAll(inbound,outbound).ConfigureAwait(false);} catch {}
                return;
              }
            }
          }
        }
      } catch { /* Peer cancelled or worker stopped. Never log request data. */ }
      finally {Interlocked.Decrement(ref active);}
    }
    public void Dispose() {
      if(closing)return;
      closing=true;Target=null;listener.Stop();
    }
  }

  sealed class Lifetime {
    readonly TimeSpan delay;
    DateTime lastUse=DateTime.MinValue;
    public Lifetime(int seconds) {delay=TimeSpan.FromSeconds(seconds);}
    public bool Need(DateTime now,bool desktop,bool always,int requests,bool manual) {
      if(desktop || always || requests>0 || manual)lastUse=now;
      if(lastUse>now)lastUse=now;
      return now-lastUse<delay;
    }
  }
}
