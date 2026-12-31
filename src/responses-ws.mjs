import {createRequire} from 'node:module'
import {existsSync} from 'node:fs'
import {OFFICIAL,MAX_BODY,validModel,classify,turnMetadata,parseJSON,relayBody,canReplay,hasOutput,openingEvent} from './protocol.mjs'
import {limitError,subscriptionAuth} from './quota.mjs'
import {reasoningRefusal} from './history.mjs'

// The installer carries the pinned JS implementation. HTTP-only sessions
// never load the frame parser or allocate a WebSocket server.
const require=createRequire(import.meta.url)
const HEARTBEAT=20000
// Leave headroom before the one-hour Responses connection limit.
const MAX_AGE=55*60*1000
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
          const dispatch=()=>allowed() && !signal?.aborted?request.end():request.destroy(new Error('route_changed'))
          if(socket.authorized || request.reusedSocket)dispatch()
          else socket.once('secureConnect',dispatch)
        })
      }
    })
    // Include DNS, proxy and TLS setup in the fallback deadline.
    const deadline=setTimeout(()=>{reject(new Error('timeout'));peer.terminate()},8000)
    peer.once('unexpected-response',(_req,res)=>{
      reject(Object.assign(new Error('handshake'),{status:res.statusCode}))
      res.destroy()
      peer.terminate()
    })
    let response
    peer.once('upgrade',res=>{response=res.headers;res.socket.setKeepAlive(true,15000)})
    peer.on('error',err=>{clearTimeout(deadline);reject(err)})
    peer.once('open',()=>{clearTimeout(deadline);resolve({peer,headers:response})})
  })
}

// One explicit test, no conversation data and no HTTP inference fallback.
// Only send the non-generating Responses warmup after a valid upgrade.
export async function probeWebSocket(site,model,executable,agent) {
  const headers={originator:'Codex Desktop','openai-beta':'responses_websockets=2026-02-06'}
  if(site) {
    if(!site.key)return {status:'key'}
    headers.authorization='Bearer '+site.key
  } else {
    const auth=await subscriptionAuth(executable).catch(()=>null)
    if(!auth?.token)return {status:'auth'}
    headers.authorization='Bearer '+auth.token
    headers['chatgpt-account-id']=auth.accountId
  }
  const start=performance.now()
  let peer
  try {
    const url=(site?site.baseUrl:OFFICIAL)+'/responses'
    peer=(await connectWebSocket({url,headers,allowed:()=>true},agent)).peer
    const ms=Math.round(performance.now()-start)
    if(!validModel(model))return {status:'handshake',ms}
    const status=await new Promise(resolve=>{
      const timer=setTimeout(()=>finish('handshake'),6000)
      function finish(value){clearTimeout(timer);resolve(value)}
      peer.once('close',()=>finish('handshake'))
      peer.once('error',()=>finish('handshake'))
      peer.on('message',bytes=>{
        const event=parseJSON(bytes),r=event?.response
        if(event?.delta || event?.type==='response.output_item.added' || event?.type==='response.output_item.done' ||
          r?.output?.length || r?.usage?.output_tokens>0)
          return finish('generated')
        if(event?.type==='response.completed')
          return finish(r?.id && !r.error && (!r.status || r.status==='completed')?'supported':'handshake')
        if(event?.type!=='error' && event?.type!=='response.failed' && event?.type!=='response.incomplete')return
        const error=r?.error??event.error
        if(limitError(event) || error?.code==='insufficient_quota')return finish('quota')
        if(['model_not_found','unsupported_model','model_not_supported'].includes(error?.code))return finish('model')
        const code=Number(event.status??event.status_code??error?.status)
        if([401,403].includes(code) || error?.code==='invalid_api_key')return finish('auth')
        finish('handshake')
      })
      // Some providers reject empty input, others ignore generate:false.
      // Use a tiny fixed instruction and stop on the first generated output.
      peer.send(JSON.stringify({type:'response.create',model,generate:false,store:false,stream:true,
        input:[{type:'message',role:'developer',content:[{type:'input_text',text:'Connection test. Return OK only.'}]}],
        instructions:'Return OK only.',tools:[]}))
    })
    return {status,ms}
  } catch(err) {
    const code=err.status
    const status=[401,403].includes(code)?'auth':[404,405,426].includes(code)?'unsupported':
      err.message==='timeout'||err.code==='ETIMEDOUT'?'timeout':'error'
    return {status,code}
  } finally {peer?.terminate()}
}

// One connection has exactly one upstream. Codex can reuse it on model
// changes, including for a request that references an earlier response.
// Close before forwarding a mismatched frame so Codex can reconnect with
// its full history. Only an explicit validation rejection before any other
// frame permits bounded recovery on the same socket.
export function bridgeResponses({req,socket,head,peer,headers,model,slug,site,allowed,authorize,
  observe,report,active,connections,auto,refused,prepareHistory}) {
  const WebSocket=sockets()
  const server=new WebSocket.Server({noServer:true,clientTracking:false,maxPayload:MAX_BODY})
  server.on('headers',lines=>{
    for(const key of ['x-codex-turn-state','x-models-etag','openai-model','x-request-id'])
      if(typeof headers[key]==='string')lines.push(key+': '+headers[key])
  })
  socket.once('close',()=>peer.terminate())
  server.handleUpgrade(req,socket,head,client=>{
    const stop=()=>{client.terminate();peer.terminate()}
    let busy=false,checking=false,draining=false,paused=false,last,timer
    let portable,opening,cacheKey,thread,plan,remember
    const opened=Date.now()
    let seen
    const stale=(now=Date.now())=>now-opened>=MAX_AGE || now-seen>=2*HEARTBEAT
    connections.set(socket,drain=>{
      if(!busy && !checking)stop()
      else if(drain)draining=true
    })
    function resting() {
      busy=false
      seen=Date.now()
      clearTimeout(timer)
      timer=setTimeout(stop,120000)
      timer.unref()
    }
    // Test the upstream while idle, without increasing the idle timeout.
    // Never retire a connection while a generation is in progress.
    peer.on('pong',()=>{seen=Date.now()})
    const ping=setInterval(()=>{
      if(!busy && stale())return stop()
      if(peer.readyState===WebSocket.OPEN)peer.ping()
    },HEARTBEAT)
    ping.unref()
    client.on('error',stop)
    peer.on('error',()=>peer.terminate())
    peer.once('close',()=>{
      if(client.readyState!==WebSocket.OPEN)return
      // A transport failure belongs to Codex's native retry policy.
      if(busy)report('connection',0)
      client.close(busy?1011:1000)
    })
    client.once('close',()=>{
      connections.delete(socket)
      clearInterval(ping)
      clearTimeout(timer)
      peer.terminate()
    })
    resting()
    client.on('message',async (bytes,binary)=>{
      if(checking || binary || draining)return stop()
      const body=parseJSON(bytes)
      if(body?.type==='response.cancel' && busy) {
        // A late refusal must not trigger failover for a cancelled request.
        opening=false
        plan=remember=undefined
        return peer.send(bytes,{binary:false})
      }
      const meta=turnMetadata(body)
      if(busy || body?.type!=='response.create' || body.model!==slug || classify(body,meta)!=='inference')return stop()
      // Some paid endpoints bill generate:false as a normal request. Decline
      // speculative warmup before dispatch. Codex opens the first real turn
      // with full input and no dependency on a fabricated response ID.
      if(site && body.generate===false)return stop()
      if(site?.compactEndpoint && Array.isArray(body.input) && body.input.at(-1)?.type==='compaction_trigger')return stop()
      cacheKey=body.prompt_cache_key
      thread=meta?.thread_id??body.client_metadata?.thread_id
      if(body.previous_response_id && (body.previous_response_id!==last?.id ||
        last.cacheKey!==cacheKey || last.thread!==thread))return stop()
      // Keep reading cancellations while quota or account checks are pending.
      // No generation is in flight until we hand this frame to the upstream.
      checking=true
      clearTimeout(timer)
      try {
        await active(meta)
        if(!allowed() || client.readyState!==WebSocket.OPEN)return stop()
        if(auto) {
          portable=canReplay(body,last?.portable?last.id:undefined)
          if(site && !portable) {
            report('context',0)
            return client.send(JSON.stringify({type:'error',status:400,error:{type:'invalid_request_error',
              code:'codex_relay_error',message:'CodexRelay: This input references remote data. Select the original provider.'}}),stop)
          }
          opening=true
        }
        if(site && (!await authorize() || !allowed()))return stop()
        if(stale() || client.readyState!==WebSocket.OPEN || peer.readyState!==WebSocket.OPEN)return stop()
        let payload=relayBody(body,bytes,model,!site)
        plan=prepareHistory(body,thread)
        if(plan?.initial)payload=Buffer.from(JSON.stringify(plan.initial))
        if(body.generate!==false)report('ws',101)
        checking=false
        busy=true
        client.pause()
        peer.send(payload,{binary:false},err=>{
          if(err)return stop()
          client.resume()
        })
      } catch {stop()}
    })
    peer.on('message',(bytes,binary)=>{
      if(client.readyState!==WebSocket.OPEN)return
      // Forward deltas without JSON parsing. Only inspect protocol events
      // that change quota, history ownership or in-flight status.
      if(plan || opening || bytes.includes('codex.rate_limits') || bytes.includes('response.completed') ||
         bytes.includes('response.failed') || bytes.includes('response.incomplete') || bytes.includes('"error"')) {
        const event=parseJSON(bytes)
        // Release the history on the first frame, even for a keepalive.
        const pending=plan
        plan=undefined
        if(pending && !binary && !draining && busy && bytes.length<=65536 && event?.type==='error' &&
           reasoningRefusal(event,Number(event.status??event.status_code??event.error?.status)) && allowed(true)) {
          const retry=pending.retry(event.error)
          if(retry) {
            // Only a different, explicit rejection can advance recovery.
            if(!remember)plan=pending
            remember=pending.remember
            return peer.send(JSON.stringify(retry),{binary:false},err=>{if(err)stop()})
          }
        }
        const failure=event?.type==='response.failed' || event?.type==='error'
        if(opening && (bytes.length>65536 || (failure?hasOutput(event):!openingEvent(event))))opening=false
        if(event?.type==='codex.rate_limits') {
          if(site)return
          observe(event)
        }
        if(failure || event?.type==='response.completed' || event?.type==='response.incomplete') {
          // A late terminal event cannot complete a future request.
          if(!busy)return stop()
          const completed=event.type==='response.completed' && !event.response?.error &&
            (!event.response?.status || event.response.status==='completed')
          if(completed)remember?.()
          remember=undefined
          last=completed?{id:event.response?.id,portable,cacheKey,thread}:undefined
          if(failure) {
            const error=event.response?.error??event.error
            const status=Number(event.status??event.status_code??error?.status)||0
            if(refused(event,status,auto && opening && portable && !draining))return stop()
            report(error?.code==='invalid_encrypted_content'?'encrypted':'wsError',0)
            // As with HTTP, a site's billing or key error must not affect
            // the ChatGPT login or signal that the subscription is empty.
            if(site && (limitError(event) || [401,407].includes(status) ||
              bytes.includes(site.key) || bytes.includes('invalid_api_key'))) {
              bytes=JSON.stringify({type:'error',status:403,error:{type:'invalid_request_error',
                code:'provider_error',message:'Check the selected provider’s key and balance.'}})
              binary=false
            }
          }
          opening=false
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
