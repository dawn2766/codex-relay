import {createRequire} from 'node:module'
import {existsSync} from 'node:fs'
import {OFFICIAL,MAX_BODY,validModel,classify,turnMetadata,parseJSON,relayBody,canReplay,hasOutput,openingEvent,
  clearEncoding,metadataHeader,responseEvents} from './protocol.mjs'
import {limitError,subscriptionAuth} from './quota.mjs'
import {reasoningRefusal,ownerUnavailable} from './history.mjs'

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

function accept(req,socket,head,headers,open) {
  const WebSocket=sockets()
  const server=new WebSocket.Server({noServer:true,clientTracking:false,maxPayload:MAX_BODY})
  server.on('headers',lines=>{
    for(const key of ['x-codex-turn-state','x-models-etag','openai-model','x-request-id'])
      if(typeof headers[key]==='string')lines.push(key+': '+headers[key])
  })
  server.handleUpgrade(req,socket,head,open)
}

const errorStatus=e=>Number(e.status??e.status_code??e.response?.error?.status??e.error?.status??e.error?.status_code)||0
// These site errors must neither log Codex out of ChatGPT nor start a
// second retry loop over HTTP. Codex treats a WS 403 as retryable.
function siteFailure(event,bytes,key) {
  const status=errorStatus(event)
  if(!limitError(event) && ![401,407].includes(status) &&
    !bytes.includes(key) && !bytes.includes('invalid_api_key'))return
  return {type:'invalid_request_error',code:'provider_error',message:'Check the selected provider’s key and balance.'}
}

// Codex remembers a 426 for the whole session. On a mixed route keep the
// local upgrade, send one full request through normal HTTP routing and close
// with the terminal frame. Codex owns history reconstruction on reconnect.
export function bridgeHttp({req,socket,head,connections,dispatch,hints,slug}) {
  accept(req,socket,head,hints,client=>{
    const abort=new AbortController()
    let busy=false
    const stop=()=>{abort.abort();client.terminate()}
    const timer=setTimeout(stop,120000).unref()
    connections.set(socket,()=>{if(!busy)stop()})
    client.on('error',stop)
    client.once('close',()=>{
      clearTimeout(timer)
      connections.delete(socket)
      abort.abort()
    })
    function fail(status,error,headers={}) {
      if(client.readyState!==client.OPEN)return
      const hints={}
      for(const key of ['x-request-id','retry-after','retry-after-ms'])
        if(headers[key])hints[key]=headers[key]
      client.send(JSON.stringify({type:'error',status,error,headers:hints}))
      client.close(1000)
    }
    async function frames(remote,site) {
      const stream=remote.bytes?[remote.bytes]:remote.stream
      for await(const data of responseEvents(stream,remote.headers['content-encoding'])) {
        if(client.readyState!==client.OPEN)return
        if(!data || data==='[DONE]')continue
        // Most deltas require no parsing. Never infer completion from text.
        const event=/response\.(?:completed|failed|incomplete)|codex\.rate_limits|"error"/.test(data)?parseJSON(data):null
        const type=event?.type
        if(site && type==='codex.rate_limits')continue
        if(site && (type==='error' || type==='response.failed')) {
          const error=siteFailure(event,data,site.key)
          if(error)return fail(400,error)
        }
        if(type==='response.completed' || type==='response.failed' || type==='response.incomplete' || type==='error') {
          client.send(data)
          return client.close(1000)
        }
        if(client.bufferedAmount>256*1024)
          await new Promise((resolve,reject)=>client.send(data,err=>err?reject(err):resolve()))
        else client.send(data)
      }
      // A truncated upstream is a transport error, never a completion.
      stop()
    }
    client.on('message',async (bytes,binary)=>{
      if(busy || binary)return stop()
      const body=parseJSON(bytes),meta=turnMetadata(body)
      if(body?.type!=='response.create' || body.generate===false || body.previous_response_id ||
        body.stream===false || (slug && body.model!==slug) || classify(body,meta)!=='inference')return stop()
      busy=true
      clearTimeout(timer)
      try {
        const headers={...req.headers,accept:'text/event-stream','content-type':'application/json','accept-encoding':'identity'}
        clearEncoding(headers)
        for(const key of Object.keys(headers))if(key.startsWith('sec-websocket-'))delete headers[key]
        delete headers.connection
        delete headers.upgrade
        delete headers['openai-beta']
        delete body.type
        delete body.generate
        // Prewarm can carry a real first turn. Use the frame's own labels.
        if(meta)headers['x-codex-turn-metadata']=metadataHeader(meta)
        const fields=body.client_metadata
        if(fields) {
          if(fields.ws_request_header_x_openai_internal_codex_responses_lite==='true')
            headers['x-openai-internal-codex-responses-lite']='true'
          delete fields.ws_request_header_x_openai_internal_codex_responses_lite
          delete fields['x-codex-ws-stream-request-start-ms']
          // HTTP carries this only in the destination-bound request header.
          delete fields['x-codex-turn-state']
        }
        await dispatch({url:req.url,socket,headers,method:'POST',frame:body},{fail,frames,signal:abort.signal})
      } catch {stop()}
    })
  })
}

// One connection has exactly one upstream. Codex can reuse it on model
// changes, including for a request that references an earlier response.
// Close before forwarding a mismatched frame so Codex can reconnect with
// its full history. Only an explicit validation rejection before any other
// frame permits bounded recovery on the same socket.
export function bridgeResponses({req,socket,head,peer,headers,model,slug,site,allowed,authorize,compactHttp,
  observe,report,active,connections,auto,refused,prepareHistory,turnState,ownerDelay}) {
  const WebSocket=sockets()
  socket.once('close',()=>peer.terminate())
  accept(req,socket,head,headers,client=>{
    const stop=()=>{client.terminate();peer.terminate()}
    let busy=false,checking=false,draining=false,paused=false,last,timer
    let portable,opening,cacheKey,thread,plan,remember,ownerTurn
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
        plan=remember=ownerTurn=undefined
        return peer.send(bytes,{binary:false})
      }
      const meta=turnMetadata(body)
      if(busy || body?.type!=='response.create' || body.model!==slug || classify(body,meta)!=='inference')return stop()
      // Some paid endpoints bill generate:false as a normal request. Decline
      // speculative warmup before dispatch. Codex opens the first real turn
      // with full input and no dependency on a fabricated response ID.
      if(site && body.generate===false)return stop()
      if(compactHttp && Array.isArray(body.input) && body.input.at(-1)?.type==='compaction_trigger')return stop()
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
        const fields=body.client_metadata
        let changed=false
        // A reconnect can echo the first provider's state inside the frame,
        // even after the handshake switched to another provider.
        if(fields?.['x-codex-turn-state']) {
          const state=turnState(meta?.turn_id?meta:fields)
          changed=state!==fields['x-codex-turn-state']
          if(state)fields['x-codex-turn-state']=state
          else delete fields['x-codex-turn-state']
        }
        let payload=relayBody(body,bytes,model,!site)
        plan=prepareHistory(body,thread)
        if(plan?.initial)payload=Buffer.from(JSON.stringify(plan.initial))
        else if(changed && payload===bytes)payload=Buffer.from(JSON.stringify(body))
        if(body.generate!==false)report('ws',101)
        // Codex can reconstruct a rejected delta on a new connection.
        // Back off only on repeated refusals of complete inputs.
        if(site && !body.previous_response_id)ownerTurn=meta?.turn_id?meta:fields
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
      const firstTurn=ownerTurn
      ownerTurn=undefined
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
            const status=errorStatus(event)
            if(refused(event,status,auto && opening && portable && !draining))return stop()
            const replacement=site && siteFailure(event,bytes,site.key)
            if(site && ownerUnavailable(status,event.response??event)) {
              report('owner',409)
              if(firstTurn && !binary && !draining && !replacement && bytes.length<=65536 &&
                 event.type==='error' && allowed(true)) {
                const seconds=ownerDelay(firstTurn,event.headers)
                if(seconds)bytes=JSON.stringify({...event,headers:{...event.headers,'retry-after':String(seconds)}})
              }
            } else report(error?.code==='invalid_encrypted_content'?'encrypted':'wsError',0)
            if(replacement) {
              bytes=JSON.stringify({type:'error',status:400,error:replacement})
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
