import {createRequire} from 'node:module'
import {existsSync} from 'node:fs'
import {MAX_BODY,classify,parseJSON,relayBody} from './protocol.mjs'
import {limitError} from './quota.mjs'

// The installer carries the pinned JS implementation. HTTP-only sessions
// never load the frame parser or allocate a WebSocket server.
const require=createRequire(import.meta.url)
let WS
function sockets() {
  return WS??=require(existsSync(new URL('./ws/index.js',import.meta.url))?'./ws/index.js':'ws')
}

// Complete TLS and check the current binding before releasing credentials.
// No redirects, retries or inherited handshake keys on the second connection.
export function connectWebSocket({url,headers,allowed,signal},agent) {
  const WebSocket=sockets()
  for(const name of Object.keys(headers))if(name.startsWith('sec-websocket-'))delete headers[name]
  return new Promise((resolve,reject)=>{
    const peer=new WebSocket(url.replace(/^https:/,'wss:'),{
      agent,headers,signal,maxPayload:MAX_BODY,
      perMessageDeflate:{clientNoContextTakeover:true,serverNoContextTakeover:true,
        threshold:4096,zlibDeflateOptions:{level:2}},
      finishRequest(request) {
        request.once('socket',socket=>{
          const dispatch=()=>allowed() && !signal.aborted?request.end():request.destroy(new Error('route_changed'))
          if(socket.authorized || request.reusedSocket)dispatch()
          else socket.once('secureConnect',dispatch)
        })
      }
    })
    // Include DNS, proxy and TLS setup in the fallback deadline.
    const deadline=setTimeout(()=>peer.terminate(),8000)
    let response
    peer.once('upgrade',res=>{response=res.headers;res.socket.setKeepAlive(true,15000)})
    peer.on('error',err=>{clearTimeout(deadline);reject(err)})
    peer.once('open',()=>{clearTimeout(deadline);resolve({peer,headers:response})})
  })
}

// One connection has exactly one upstream. Codex can reuse it on model
// changes, including for a request that references an earlier response.
// Close before forwarding a mismatched frame so Codex can reconnect with
// its full history. Relay itself never resends an inference.
export function bridgeResponses({req,socket,head,peer,headers,model,slug,site,allowed,authorize,
  observe,report,active,connections,idleMs}) {
  const WebSocket=sockets()
  const server=new WebSocket.Server({noServer:true,clientTracking:false,maxPayload:MAX_BODY})
  server.on('headers',lines=>{
    for(const key of ['x-codex-turn-state','x-models-etag','openai-model','x-request-id'])
      if(typeof headers[key]==='string')lines.push(key+': '+headers[key])
  })
  socket.once('close',()=>peer.terminate())
  peer.once('close',()=>socket.destroy())
  server.handleUpgrade(req,socket,head,client=>{
    const stop=()=>{client.terminate();peer.terminate()}
    let busy=false,checking=false,draining=false,paused=false,lastId,timer
    connections.set(socket,drain=>{
      if(!busy)stop()
      else if(drain)draining=true
    })
    function resting() {
      busy=false
      clearTimeout(timer)
      timer=setTimeout(stop,idleMs)
      timer.unref()
    }
    // Keep intermediary idle timers from cutting off a long tool or
    // reasoning step. Do not extend the lifetime of an unused connection.
    const ping=setInterval(()=>{
      if(busy && peer.readyState===WebSocket.OPEN)peer.ping()
    },25000)
    ping.unref()
    client.on('error',stop)
    peer.on('error',stop)
    client.once('close',()=>{
      connections.delete(socket)
      clearInterval(ping)
      clearTimeout(timer)
      peer.terminate()
    })
    resting()
    client.on('message',async (bytes,binary)=>{
      if(checking || binary || draining || !allowed())return stop()
      const body=parseJSON(bytes)
      if(body?.type==='response.cancel' && busy)return peer.send(bytes,{binary:false})
      if(busy || body?.type!=='response.create' || body.model!==slug || classify(body)!=='inference' ||
         (body.previous_response_id && body.previous_response_id!==lastId))return stop()
      busy=checking=true
      clearTimeout(timer)
      client.pause()
      try {
        active()
        if(site && !await authorize())return stop()
        if(!allowed() || client.readyState!==WebSocket.OPEN || peer.readyState!==WebSocket.OPEN)return stop()
        const payload=!site && slug===model?bytes:relayBody(body,bytes,model,!site)
        report('ws',101)
        peer.send(payload,{binary:false},err=>{
          if(err)return stop()
          checking=false
          client.resume()
        })
      } catch {stop()}
    })
    peer.on('message',(bytes,binary)=>{
      if(client.readyState!==WebSocket.OPEN)return
      // Forward deltas without JSON parsing. Only inspect protocol events
      // that change quota, history ownership or in-flight status.
      if(bytes.includes('codex.rate_limits') || bytes.includes('response.completed') ||
         bytes.includes('response.failed') || bytes.includes('response.incomplete') || bytes.includes('"error"')) {
        const event=parseJSON(bytes)
        if(event?.type==='codex.rate_limits') {
          if(site)return
          observe(event)
        }
        if(busy && ['response.completed','response.failed','response.incomplete','error'].includes(event?.type)) {
          lastId=event.type==='response.completed'?event.response?.id:undefined
          if(event.type==='response.failed' || event.type==='error') {
            report('wsError',0)
            // As with HTTP, a site's billing or key error must not affect
            // the ChatGPT login or signal that the subscription is empty.
            if(site && (limitError(event) || [401,407].includes(event.status) ||
              bytes.includes(site.key) || bytes.includes('invalid_api_key'))) {
              bytes=JSON.stringify({type:'error',status:403,error:{type:'invalid_request_error',
                code:'provider_error',message:'Check the selected provider’s key and balance.'}})
              binary=false
            }
          }
          if(draining)return client.send(bytes,{binary},stop)
          resting()
        }
      }
      client.send(bytes,{binary})
      if(!paused && client.bufferedAmount>256*1024) {
        paused=true
        peer.pause()
        socket.once('drain',()=>{paused=false;peer.resume()})
      }
    })
  })
}
