import https from 'node:https'

// One outbound attempt. Codex owns retry limits, backoff and cancellation.
// An idle pooled connection may disappear between turns. Retire it promptly
// and never replay an upload just because the peer reset a socket.
export function transport(proxy,{connectMs=15000,idleMs=300000,ca}={}) {
  const agent=new https.Agent({keepAlive:true,maxSockets:48,maxFreeSockets:6,timeout:4000,
    ...(ca?{ca}:{}),...(proxy?{proxyEnv:{HTTPS_PROXY:proxy}}:{})})
  function open({url,method,headers,body,signal,allowed,upgrade}) {
    return new Promise((resolve,reject)=>{
      const request=https.request(url,{method,agent,signal,headers:Buffer.isBuffer(body)?
        {...headers,'content-length':body.length}:headers})
      let started=false
      const timeout=code=>request.destroy(Object.assign(new Error(code),{code}))
      const timer=setTimeout(()=>timeout('RELAY_CONNECT_TIMEOUT'),connectMs)
      request.once('close',()=>clearTimeout(timer))
      request.on('error',err=>{
        clearTimeout(timer)
        reject(Object.assign(new Error('transport_failed'),{code:err.code,unsent:!started}))
      })
      request.once('socket',socket=>{
        function dispatch() {
          clearTimeout(timer)
          if(signal?.aborted || request.destroyed)return
          // Revalidate before the first byte, including on a reused socket.
          if(allowed && !allowed())return timeout('RELAY_ROUTE_CHANGED')
          started=true
          request.setTimeout(idleMs,()=>timeout('RELAY_IDLE_TIMEOUT'))
          request.setSocketKeepAlive(true,15000)
          if(upgrade || Buffer.isBuffer(body))request.end(body)
          else {
            body.once('error',err=>request.destroy(err))
            body.pipe(request)
          }
        }
        if(request.reusedSocket || socket.authorized)dispatch()
        else socket.once('secureConnect',dispatch)
      })
      request.once('response',stream=>resolve({status:stream.statusCode,headers:stream.headers,stream}))
      if(upgrade)request.once('upgrade',(res,socket,head)=>{
        socket.setTimeout(0)
        resolve({status:res.statusCode,headers:res.headers,socket,head})
      })
    })
  }
  open.close=()=>agent.destroy()
  // WebSocket handshakes share the proxy, trust store and destination limits.
  open.agent=agent
  return open
}
