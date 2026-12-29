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
    readonly Stopwatch idle=new Stopwatch();
    volatile bool closing;
    int active;
    // Requests arriving during startup or worker recovery wait on one
    // signal. No polling and no request replay.
    static TaskCompletionSource<bool> Pending() {
      return new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
    }
    volatile TaskCompletionSource<bool> pending=Pending();
    volatile WorkerLink target;
    public WorkerLink Target {
      get{return target;}
      set {
        if(value==null && target!=null && !closing)pending=Pending();
        target=value;
        if(value!=null || closing)pending.TrySetResult(true);
      }
    }
    public int Connections {get{return Volatile.Read(ref active);}}
    // Park the worker and accept new clients under the same lock. A client
    // arriving at the idle deadline waits for the new pipe instead of
    // connecting to a process that is about to exit.
    public bool ParkIfIdle(int seconds) {
      lock(idle) {
        if(active!=0 || (idle.IsRunning && idle.Elapsed.TotalSeconds<seconds))return false;
        Target=null;
        return true;
      }
    }
    public Gateway(int port,Action wake=null,bool warm=false) {
      this.wake=wake;
      if(warm)idle.Start();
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
          lock(idle) {
            if(active>=96){socket.Close();continue;}
            active++;
          }
          Forward(socket);
          if(Target==null && wake!=null)wake();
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
            var ready=pending.Task;
            var target=Target;
            if(target==null) {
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
      finally {lock(idle)if(--active==0)idle.Restart();}
    }
    public void Dispose() {
      if(closing)return;
      closing=true;Target=null;listener.Stop();
    }
  }

}
