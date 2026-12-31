import http from 'node:http'
import {hash} from 'node:crypto'
import {pipeline} from 'node:stream/promises'
import {limitError} from './quota.mjs'
import {Availability} from './availability.mjs'
import {ModelCatalog} from './catalog.mjs'
import {bridgeResponses,bridgeHttp} from './responses-ws.mjs'
import {History,reasoningRefusal,ownerUnavailable,compactRequest,compactResponse,checkCompaction,isCompact} from './history.mjs'
import {OFFICIAL,MAX_BODY,readBody,decode,parseJSON,isAlias,validModel,aliasHint,rewriteAliasHints,chatAuth,
  officialHeaders,relayHeaders,relayBody,publicHeaders,hasOutput,openingEvent,switchableTurn,classify,
  canReplay,observeFrames,clearEncoding} from './protocol.mjs'

const LIMIT=64*1024
const MAX_RECENT_TURNS=128
// Leave the first reconnect fast. Give a temporarily unavailable owner
// time to return without adding attempts or holding requests in Relay.
const OWNER_RETRY_SECONDS=[0,2,8,30,60]
const TURN_STATE='x-codex-turn-state'
const turnKey=(account,meta,headers)=>meta?.turn_id && JSON.stringify([account,meta.thread_id??headers['thread-id'],meta.turn_id])
// A new key can represent a different upstream account. Never keep the raw
// key in turn history or use this local identifier as a prompt cache key.
const siteBinding=site=>site.id+'@'+site.baseUrl+'#'+hash('sha256',site.key)
const isSSE=h=>/^text\/event-stream\b/i.test(h['content-type']||'')
const signedOut=s=>s.login==='api' || s.login==='signedOut'
const independent=(site,token)=>!site.disabled && site.key && site.key!==token
const backup=(site,token)=>!site.excludeFromAuto && independent(site,token)
const delegates=(site,compacting,packed)=>site?.compactTarget &&
  (compacting || (packed && site.compactTarget==='auto'))
const routeLabel=(mode,alias)=>alias?'model':(mode==='auto' || mode==='official')?mode:'fixed'
const localError=(res,status,message)=>{
  if(res.destroyed)return
  if(res.headersSent){res.destroy();return}
  const error={type:'codex_relay_error',message:'CodexRelay: '+message}
  if(res.fail)return res.fail(status,error)
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store',connection:'close'})
  res.end(JSON.stringify({error}))
}
const disconnected=res=>localError(res,400,'Relay is disconnected. Reload the conversation with its original provider.')
const changedRoute=res=>localError(res,503,'Settings changed. Please retry.')

async function readModelRequest(req) {
  if(req.frame) {
    const raw=Buffer.from(JSON.stringify(req.frame))
    return {raw,decoded:raw}
  }
  const raw=await readBody(req)
  let decoded
  try{decoded=await decode(raw,req.headers['content-encoding'])}catch{}
  return {raw,decoded}
}

async function forward(res,remote,site) {
  if(res.frames) {
    if(remote.status===200 && isSSE(remote.headers))return res.frames(remote,site)
    const bytes=await smallReply(remote)
    const data=parseJSON(bytes)
    const message=remote.status===409 && (data?.message??data?.detail??(typeof data==='string'?data:bytes?.toString()))
    const error=data?.error??(ownerUnavailable(remote.status,message)?{message}:undefined)
    if(!remote.bytes)(remote.source??remote.stream).destroy?.()
    return res.fail(remote.status>=400?remote.status:400,error??{type:'codex_relay_error',
      message:'Expected a Responses stream. Upstream HTTP '+remote.status+'.'},remote.headers)
  }
  res.writeHead(remote.status,publicHeaders(remote.headers,!site))
  if(remote.bytes){res.end(remote.bytes);return}
  res.flushHeaders()
  await pipeline(remote.stream,res)
}

// When an error body cannot be passed through, keep the provider's backoff.
function providerError(res,remote,status,message) {
  if(res.fail)return res.fail(status===403?400:status,{type:'provider_error',message},remote.headers)
  for(const name of ['retry-after','retry-after-ms']) {
    const value=remote.headers[name]
    if(value && (/^\d+$/.test(value) || (name==='retry-after' && Number.isFinite(Date.parse(value)))))
      res.setHeader(name,value)
  }
  return localError(res,status,message)
}

async function* resume(head,it,pending) {
  yield* head
  if(pending) {
    const chunk=await pending
    if(chunk.done)return
    yield chunk.value
  }
  yield* it
}

// Inspect bounded replies only. Keep the wire bytes for transparent forwarding
// if a catalog cannot be extended or a rejection cannot trigger failover.
async function smallReply(remote,limit=LIMIT) {
  if(remote.inspected)return remote.decoded
  remote.inspected=true
  if(Number(remote.headers['content-length'])>limit)return
  const it=remote.stream[Symbol.asyncIterator](),head=[]
  let size=0
  for(;;) {
    const {done,value}=await it.next()
    if(done)break
    head.push(value)
    size+=value.length
    if(size>limit){remote.source=remote.stream;remote.stream=resume(head,it);return}
  }
  remote.bytes=Buffer.concat(head,size)
  try {
    remote.decoded=await decode(remote.bytes,remote.headers['content-encoding'],limit)
    return remote.decoded
  }catch{return}
}

// Auto mode only. Look for an immediate official quota rejection. Stop at
// output, an unfamiliar event, 64 KiB or 32 ms, whichever happens first.
// The passive quota observer remains attached after the stream is committed.
async function officialOpening(remote,observe) {
  let open=true,denied=false
  const stream=remote.stream
  const it=observeFrames(stream,event=>{
    const refusal=event && observe(event)
    if(!open)return false
    // Examine the remainder of the same chunk before acting on a refusal.
    // A mixed chunk containing output or usage must never be replayed.
    if(refusal?hasOutput(event):!openingEvent(event)) {
      denied=false
      open=false
    } else if(refusal)denied=true
    return open
  },remote.headers['content-encoding'])
  let timer,pending,size=0
  const head=[]
  const deadline=new Promise(resolve=>{timer=setTimeout(resolve,32)})
  try {
    while(open && !denied && size<LIMIT) {
      pending=it.next()
      const chunk=await Promise.race([pending,deadline])
      if(!chunk)break
      pending=null
      if(chunk.done)break
      head.push(chunk.value)
      size+=chunk.value.length
    }
  }finally{clearTimeout(timer);open=false}
  remote.stream=resume(head,it,pending)
  if(denied)remote.closeOpening=()=>it.return()
  return denied
}

// Some gateways resolve the model first, then reject every route because
// none supports the standalone API format. This says nothing about inference.
function unsupportedCompact(status,json) {
  const error=json?.error
  return status===422 && error?.type==='invalid_model_error' && !error.code &&
    !json.usage && !json.response && !error.usage && !hasOutput(json) &&
    /^model not found: [^\r\n]+ \(all candidates were removed by api_format:/i.test(error.message??'')
}

// A site-specific refusal can move a request. Content, context, permission,
// rate-limit and server errors belong to the client, including its retries.
function rejection(status,json,compact,bytes) {
  if(hasOutput(json))return 0
  const e=json?.response?.error??json?.error??json
  const code=e?.code??e?.type
  // Responses WebSocket failures may carry only the structured error code.
  if(status===401 || (!status && code==='invalid_api_key'))return 60
  if((!status || [402,429].includes(status)) && ['insufficient_quota','billing_hard_limit_reached','quota_exhausted',
    'usage_limit_reached','usage_limit_exceeded'].includes(code))return 60
  const modelError=[400,404,422].includes(status)
  if((!status || modelError) && ['model_not_found','unsupported_model','model_not_supported'].includes(code))return 300
  if(modelError) {
    if(!code && /^(?:(?:the )?model (?:['"\x60]?[\w.-]+['"\x60]? )?(?:is not supported|not found|does not exist)\b|模型不存在)/i.test(e?.message??''))return 300
  }
  if(!compact || ![404,405,501].includes(status))return 0
  if(code)return code==='endpoint_not_found'?300:0
  // Bare HTTP refusals are common for gateways without /compact. A
  // missing file or another request-specific 404 must stay on this site.
  if(e && typeof e==='object' && !Object.keys(e).length)return 300
  const message=e==null?bytes.toString().trim():e.message??e.detail??e
  if(message==='')return 300
  return typeof message==='string' && /^(?:404 page not found|not found|method not allowed|not implemented)$/i.test(message)?300:0
}

export function createRelay({prefix,quota,settings,send,connect,report=()=>{},active=()=>{},authorize=async()=>true,
  bridgePort,changed=()=>{},availability=new Availability(()=>quota.now())}) {
  if(!/^\/[0-9a-f]{32,64}\/codex$/.test(prefix))throw new Error('bad_prefix')
  let host=''
  const catalog=new ModelCatalog()
  const history=new History()

  function officialHint(headers) {
    const name='x-models-etag'
    if(!headers[name])return
    catalog.sync(settings())
    headers[name]=catalog.tag(headers[name])
  }

  function autoRoute(account,model,hasSite) {
    if(!quota.canRoute(account,model))return 'pending'
    if(!quota.decision(account,model))return 'official'
    return hasSite?'paid':'reserve'
  }
  function readySites(selected,model,path) {
    const paused=availability.paused(model,path)
    if(!paused.length)return selected
    const ready=selected.filter(s=>!paused.some(p=>p.id===s.id))
    return ready.length?ready:selected
  }
  function quotaRefusal(data,account,model,activeLimit) {
    const until=limitError(data,quota.now())
    if(!until)return false
    quota.denied(account,until,model,activeLimit)
    changed()
    return true
  }

  const ownerFailures=new Map()
  function ownerDelay(turn,site,model,headers) {
    if(!turn || (headers && Object.keys(headers).some(k=>/^(retry-after(-ms)?|x-should-retry)$/i.test(k))))return
    const key=JSON.stringify([turn,site,model])
    const now=quota.now(),last=ownerFailures.get(key)
    const attempt=last && now-last.at<120?last.attempt+1:0
    if(!last && ownerFailures.size>=MAX_RECENT_TURNS)ownerFailures.delete(ownerFailures.keys().next().value)
    ownerFailures.set(key,{at:now,attempt})
    return OWNER_RETRY_SECONDS[attempt]
  }

  // Codex echoes the first state of a turn even when we change destinations
  // mid-turn. Only in that case use the new destination's own first state.
  const turns=new Map()
  function remember(turn,site,state) {
    if(!turn || !state)return
    let current=turns.get(turn)
    if(!current) {
      if(turns.size>=MAX_RECENT_TURNS)turns.delete(turns.keys().next().value)
      current=new Map()
      turns.set(turn,current)
    }
    if(!current.has(site))current.set(site,state)
  }
  async function sendTurn(turn,site,request) {
    if(!turn && !request.fromSocket)return send(request)
    const states=turns.get(turn)
    const incoming=request.headers[TURN_STATE]
    if(request.fromSocket || (states && incoming && states.get(site)!==incoming && states.values().some(value=>value===incoming))) {
      if(states?.has(site))request.headers[TURN_STATE]=states.get(site)
      else delete request.headers[TURN_STATE]
    }
    const remote=await send(request)
    if(remote.status===200)remember(turn,site,remote.headers[TURN_STATE])
    return remote
  }

  // Keep a compatibility retry on its original authenticated route. Never
  // replay a stream, a transport failure or a response with usage/output.
  async function sendModel(turn,site,request,body,account,thread) {
    const plan=history.prepare(body,account,site,thread)
    if(!plan)return sendTurn(turn,site,request)
    const transmit=payload=>{
      if(!payload)return sendTurn(turn,site,request)
      const headers={...request.headers}
      clearEncoding(headers)
      return sendTurn(turn,site,{...request,headers,body:Buffer.from(JSON.stringify(payload))})
    }
    let remote=await transmit(plan.initial)
    for(let attempt=0;attempt<2;attempt++) {
      if(![400,404,422].includes(remote.status) || isSSE(remote.headers)) {
        if(!attempt)return remote
        break
      }
      const event=parseJSON(await smallReply(remote))
      if(!reasoningRefusal(event,remote.status))return remote
      const retry=plan.retry(event.error)
      if(!retry || request.signal.aborted || !request.allowed())return remote
      remote=await transmit(retry)
    }
    // A 200 can still end in response.failed. Learn only from a completed
    // turn. Compaction replaces the old window, so it needs no cache entry.
    if(remote.status===200 && !request.url.split('?')[0].endsWith('/compact') &&
       body.input.at(-1)?.type!=='compaction_trigger') {
      if(isSSE(remote.headers)) {
        remote.stream=observeFrames(remote.stream,event=>{
          if(event?.type!=='response.completed')return true
          if(!event.response?.error && (!event.response?.status || event.response.status==='completed'))plan.remember()
          return false
        },remote.headers['content-encoding'])
      } else if(/^application\/json\b/i.test(remote.headers['content-type']||'')) {
        const data=parseJSON(await smallReply(remote))
        if(data?.status==='completed' && !data.error)plan.remember()
      }
    }
    return remote
  }

  function endpoint(req) {
    if(!host || req.headers.host!==host || req.headers.origin || req.headers['sec-fetch-site'] ||
      !req.url.startsWith(prefix+'/') || (bridgePort?req.socket.remoteAddress!=null:req.socket.remoteAddress!=='127.0.0.1'))return
    const suffix=req.url.slice(prefix.length),path=suffix.split('?')[0]
    if(!/^\/[a-z0-9_./:-]+$/i.test(path) || path.includes('..') || path.includes('//'))return
    return {path,suffix}
  }

  // All routing modes share the same passive quota readings. Only an
  // automatic turn with an eligible backup may wait for an opening refusal.
  async function checkOfficial(remote,source,model,route,canSwitch=false) {
    const {headers,status}=remote
    const account=source['chatgpt-account-id']
    catalog.hint(headers,true,source)
    quota.observeHeaders(account,model,headers)
    const refusal=[400,404,422].includes(status) && !isSSE(headers) && parseJSON(await smallReply(remote))
    const issue=refusal?.error?.code==='invalid_encrypted_content'?'encrypted':
      status===404 && reasoningRefusal(refusal,status)?'history':'http'
    report('official',issue,status,route)
    if(![200,402,403,429].includes(status))return false
    const refused=data=>quotaRefusal(data,account,model,headers['x-codex-active-limit'])
    if(!isSSE(headers)) {
      if(!canSwitch && status===200)return false
      const data=parseJSON(await smallReply(remote))
      return !hasOutput(data) && refused(data) && canSwitch
    }
    const observe=event=>{
      if(quota.observeEvent(account,model,event))changed()
      return (event?.type==='response.failed' || event?.type==='error') && refused(event)
    }
    if(canSwitch)return officialOpening(remote,observe)
    remote.stream=observeFrames(remote.stream,observe,headers['content-encoding'])
    return false
  }

  async function route(req,res) {
    const url=endpoint(req)
    if(!url)return localError(res,404,'Not found')
    if(!['POST','GET','HEAD','DELETE','PUT','PATCH'].includes(req.method))return localError(res,400,'Invalid method.')
    const {path,suffix}=url
    let signal=res.signal
    if(!signal) {
      const abort=new AbortController()
      res.once('close',()=>{if(!res.writableFinished)abort.abort()})
      signal=abort.signal
    }
    const headers=req.headers,account=headers['chatgpt-account-id']
    const cfg=settings()
    const {mode,providers,strictReserve}=cfg
    if(cfg.external)return disconnected(res)
    const modelRequest=req.method==='POST' && (path==='/responses' || path==='/responses/compact')
    if(signedOut(cfg) || (modelRequest && cfg.login && headers.authorization && !account)) {
      report('local','login',0)
      return localError(res,400,'This entry requires ChatGPT sign-in. Restore direct access and reload this conversation.')
    }
    const meta=modelRequest && switchableTurn(headers,false,cfg.codexIm)
    const fromSocket=!!req.frame
    if(fromSocket && !meta)return changedRoute(res)
    const turn=turnKey(account,meta,headers)
    const thread=meta?.thread_id??headers['thread-id']
    // A transient TOML edit disables paid routing. Never silently redirect
    // a pinned turn to the subscription while settings are unreadable.
    const canUseOfficial=s=>!s.external && !signedOut(s) &&
      (!s.unavailable || (!meta && s.login==='chatgpt' && !!account))
    if(!canUseOfficial(cfg))return localError(res,400,'Cannot read the Codex configuration. Check config.toml and retry.')
    // App-servers share models_cache.json. Even Desktop can prefetch under
    // codex_cli_rs before initialize. Sharing a catalog never grants routing.
    const listing=path==='/models' && req.method==='GET' && !cfg.unavailable &&
      (switchableTurn(headers,false,cfg.codexIm) ||
       (headers.originator && chatAuth(headers) && /[?&]client_version=\d+\./.test(suffix)))
    const official=(raw,allowed=()=>canUseOfficial(settings()),{alias,model,data}={})=>{
      const body=data?relayBody(data,raw,model,true):raw
      const fields=officialHeaders(headers,alias,model,body!==raw)
      if(listing && catalog.needsList(headers)) {
        delete fields['if-none-match']
        delete fields['if-modified-since']
      }
      return sendModel(turn,OFFICIAL,{url:OFFICIAL+suffix,method:req.method,headers:fields,body,signal,allowed,fromSocket},data,account,thread)
    }
    if(!meta && !listing) {
      // Auxiliary turns can inherit a chat's alias while using a native model.
      // Inspect only ambiguous uploads. They still cannot enter paid routing.
      let payload=req
      if(modelRequest && aliasHint(headers)) {
        const {raw,decoded}=await readModelRequest(req)
        if(signal.aborted)return
        const model=parseJSON(decoded)?.model
        if(!validModel(model))
          return localError(res,400,'Relay models are unavailable for this request. Select a regular model.')
        rewriteAliasHints(headers,model)
        payload=raw
      }
      const remote=await official(payload)
      if(modelRequest)officialHint(remote.headers)
      return forward(res,remote)
    }
    catalog.sync(cfg)
    if(listing) {
      const remote=await official(req)
      if(remote.status===200) {
        // The first model may have been added while this request was in flight.
        if(!catalog.revision)catalog.sync(settings())
        if(catalog.needsList(headers)) {
          const data=parseJSON(await smallReply(remote,4*1024*1024))
          const latest=settings()
          catalog.sync(latest)
          if(canUseOfficial(latest) && !latest.unavailable)catalog.merge(remote,data,headers)
        } else if(catalog.fallback)catalog.remember(headers,remote.headers.etag)
      }
      return forward(res,remote)
    }
    const routes=catalog.routes
    const token=headers.authorization.slice(7)
    const eligible=p=>mode==='auto'?backup(p,token):p.id===mode && independent(p,token)
    let selected=mode==='official'?[]:providers.filter(eligible)
    const direct=mode==='official' || (mode==='auto' && !strictReserve && !selected.length)
    async function directOfficial(payload,data,alias,model=data?.model??meta.model) {
      active(account,false,model,path)
      const remote=await official(payload,()=>{
        const s=settings()
        if(!canUseOfficial(s))return false
        if(alias)return s.officialModels?.includes(model) && (headers.originator!=='codex-im' || s.codexIm)
        return s.mode===mode && (mode==='official' || (!s.strictReserve && !s.providers.some(eligible)))
      },{alias,model,data})
      await checkOfficial(remote,headers,model,routeLabel(mode,alias))
      return forward(res,remote)
    }
    // Keep unknown-length uploads streaming. Codex sends encoded history
    // with a length, including ordinary turns after a provider switch.
    const hint=headers['x-codex-routing-hint']
    const siteHint=aliasHint(headers,meta)
    const passthrough=Number(headers['content-length'])>MAX_BODY ||
      (!headers['content-length'] && !meta.request_kind && path==='/responses')
    if(!fromSocket && direct && passthrough && !siteHint && (!catalog.hadModels || (meta.model && hint==='model='+meta.model)))
      return directOfficial(req)

    const {raw,decoded}=await readModelRequest(req)
    if(signal.aborted)return
    const body=req.frame??parseJSON(decoded)
    const alias=isAlias(body?.model)?body.model:undefined
    const kind=classify(body)
    if(direct && !alias && (body || !siteHint)) {
      if(kind!=='inference')return directOfficial(raw)
      return directOfficial(raw,body)
    }
    if(kind!=='inference') {
      if(kind==='unknown' || alias) {
        report('local','unsupported',0)
        return localError(res,400,'Cannot identify this model request. No provider was contacted.')
      }
      return forward(res,await official(raw))
    }
    let {model}=body
    const route=alias && routes.get(alias)
    if(alias) {
      if(!route || (route.site && !independent(route.site,token))) {
        report('local','model',0)
        return localError(res,400,'This model is unavailable. Check Relay settings or select another model in Codex.')
      }
      model=route.model
      if(!route.site)return directOfficial(raw,body,alias,model)
      selected=[route.site]
    }
    const scope=path==='/responses' && Array.isArray(body.input) && body.input.at(-1)?.type==='compaction_trigger'?
      '/responses/compact':path
    // A normal turn can carry the last compaction without requesting a new
    // one. Only the explicit continuation option delegates that turn too.
    const source=route?.site??(mode!=='auto'?selected[0]:undefined)
    const nativeAuto=!alias && mode==='auto'
    const compacting=scope==='/responses/compact'
    const packed=!compacting && (nativeAuto || source?.compactTarget==='auto') &&
      Array.isArray(body.input) && body.input.some(isCompact)
    const handoff=!route?.direct && delegates(source,compacting,packed)
    const auto=nativeAuto || !!handoff
    const label=handoff?(source.compactTarget==='compact'?'compact':'handoff'):routeLabel(mode,alias)
    if(handoff && !canReplay(body)) {
      report('local','context',0)
      return localError(res,400,'This history references remote data. Select the original provider.')
    }
    if(auto && (compacting || packed))
      selected=providers.filter(p=>backup(p,token) && !delegates(p,compacting,packed))
    const sameSource=s=>!source || s.providers.some(p=>p.id===source.id && p.baseUrl===source.baseUrl &&
      p.key===source.key && !p.disabled && p.compactTarget===source.compactTarget && (!alias || p.models?.includes(model)))
    await active(account,auto,model,scope)
    if(signal.aborted)return
    const current=settings()
    if(!canUseOfficial(current))return disconnected(res)
    if(current.mode!==mode || !sameSource(current))return changedRoute(res)
    // Never spend a protected reserve just because all compact-capable
    // alternatives have disappeared from a delegated route.
    const target=auto && autoRoute(account,model,selected.length)
    if(target==='pending') {
      report('local','pending',0)
      return localError(res,503,'Waiting for current subscription limits. No inference was sent.')
    }
    let refusal
    if(target==='official') {
      // A parallel response may reach the reserve during DNS/TLS setup.
      const remote=await official(raw,()=>{
        const s=settings()
        return canUseOfficial(s) && sameSource(s) && s.mode===mode && (!handoff || headers.originator!=='codex-im' || s.codexIm) &&
          quota.canRoute(account,model) && !quota.decision(account,model)
      },{alias,model,data:body})
      if(!await checkOfficial(remote,headers,model,label,selected.length>0))return forward(res,remote)
      const latest=settings()
      if(!canUseOfficial(latest) || latest.mode!==mode)return forward(res,remote)
      report('official','quota',remote.status)
      refusal=remote
    }
    if(!selected.length) {
      if(handoff) {
        report('local','handoffUnavailable',0)
        return localError(res,400,'Reserve protected. Enable an automatic provider with compaction support.')
      }
      if(auto)report('local','reserve',0)
      return localError(res,400,auto?'Reserve protected. Enable a site for automatic selection or select official mode.':'No independent API key available.')
    }
    // Keep the original status, stream and retry hints when failover is impossible.
    if(auto && !canReplay(body)) {
      if(refusal)return forward(res,refusal)
      report('local','context',0)
      return localError(res,400,'Automatic switching requires full input without remote references. Select the original provider in Relay.')
    }
    if(refusal?.closeOpening)await refusal.closeOpening()
    else if(refusal)refusal.stream.destroy()
    if(signal.aborted)return
    if(!await authorize(account)) {
      report('local','account',0)
      return localError(res,400,'Cannot verify that the ChatGPT account is active.')
    }
    if(signal.aborted)return
    // An official attempt may have already repaired IDs. Reuse the pristine
    // input on this rare transition so the site's own encoding is independent.
    const data=refusal?parseJSON(decoded):body
    return paid(res,{client:headers,mode,auto,selected,turn,thread,model,path,scope,signal,label,packed,sameSource,
      headers:relayHeaders(headers,providers,alias,model),body:relayBody(data,decoded,model),data})
  }

  async function paid(res,{client,mode,auto,selected,turn,thread,model,path,scope,signal,headers,body,data,label,packed,sameSource}) {
    const account=client['chatgpt-account-id'],im=client.originator==='codex-im'
    const standalone=path==='/responses' && compactRequest(data)
    if(auto) {
      selected=readySites(selected,model,scope)
      // A site just skipped during compaction should not immediately get
      // the replacement window. Unrelated, uncompressed turns keep priority.
      if(packed && selected.length>1)
        selected=readySites(selected,model,'/responses/compact')
    }
    for(const [index,site] of selected.entries()) {
      if(signal.aborted)return
      const allowed=()=>{
        const s=settings()
        return (!im || s.codexIm===true) && !s.external && !s.unavailable &&
          (!s.login || (s.login==='chatgpt' && quota.verified(account))) &&
          s.mode===mode && sameSource(s) && (!auto || !!quota.decision(account,model)) &&
          s.providers.some(p=>p.id===site.id && !p.disabled && (!auto || !p.excludeFromAuto) &&
            p.baseUrl===site.baseUrl && p.key===site.key && (!standalone || !!p.compactEndpoint===!!site.compactEndpoint) &&
            p.compactTarget===site.compactTarget)
      }
      if(!allowed())return changedRoute(res)
      const next=auto && index+1<selected.length
      const convert=standalone && site.compactEndpoint
      const endpoint=convert?'/responses/compact':path
      const fields={...headers,authorization:'Bearer '+site.key}
      if(convert) {
        fields.accept='application/json'
        delete fields['x-openai-internal-codex-responses-lite']
        delete fields['x-codex-exclude-stream-fields']
      }
      let remote
      try {
        remote=await sendModel(turn,siteBinding(site),{url:site.baseUrl+endpoint,method:'POST',
          headers:fields,body:convert?Buffer.from(JSON.stringify(standalone)):body,signal,allowed,fromSocket:!!res.frames},
          convert?standalone:data,account,thread)
      } catch(err) {
        if(signal.aborted)return
        if(err.code==='RELAY_ROUTE_CHANGED')return changedRoute(res)
        report(site.id,'connection',0)
        if(next && err.unsent)continue
        return localError(res,502,'Upstream connection interrupted.')
      }
      const {status}=remote
      catalog.hint(remote.headers,false,client)
      // A few sites return standalone JSON even for a streaming trigger.
      // Adapt a real compaction without requesting another generation.
      if(status<300) {
        const jsonWindow=standalone && /^application\/json\b/i.test(remote.headers['content-type']||'')
        if((convert || jsonWindow) && !await compactResponse(remote,standalone.input).catch(()=>false)) {
          report(site.id,'compact',status)
          return localError(res,400,'No valid compaction item. Check the site compaction setting or choose a compatible provider.')
        }
        report(site.id,'http',status,label)
        if(standalone && !remote.bytes && isSSE(remote.headers)) {
          remote.stream=observeFrames(remote.stream,checkCompaction(()=>report(site.id,'compact',status)),
            remote.headers['content-encoding'])
        }
        return forward(res,remote,site)
      }
      if(status<400) {
        remote.stream.destroy()
        report(site.id,'redirect',status)
        return localError(res,403,'Provider redirect blocked.')
      }
      const bytes=await smallReply(remote)
      const json=parseJSON(bytes)
      const owner=ownerUnavailable(status,json??(status===409 && bytes?.toString()))
      if(owner && !data.previous_response_id && !signal.aborted && allowed()) {
        const seconds=ownerDelay(turn,siteBinding(site),model,remote.headers)
        if(seconds)remote.headers['retry-after']=String(seconds)
      }
      const compact=endpoint==='/responses/compact'
      const unsupported=compact && unsupportedCompact(status,json)
      const hold=next && bytes && (unsupported?300:rejection(status,json,compact,bytes))
      // A replaced site cannot pause its successor. The next candidate
      // rechecks its own binding and the current mode before dispatch.
      if(hold && allowed())availability.mark(site,model,scope,hold)
      report(site.id,owner?'owner':unsupported?'compactUnsupported':json?.error?.code==='invalid_encrypted_content'?'encrypted':
        status===404 && reasoningRefusal(json,status)?'history':'rejected',status)
      if(hold)continue
      // A site's credentials and quota must not log Codex out of ChatGPT
      // or masquerade as exhaustion of the user's subscription.
      const authError=status===401 || status===407 || limitError(json,quota.now())
      if(authError || !bytes || bytes.includes(site.key)) {
        const source=remote.source??remote.stream
        source.destroy()
        if(authError)return providerError(res,remote,403,'Check the selected provider’s key and balance.')
        return providerError(res,remote,status,'Provider returned HTTP '+status+'.')
      }
      return forward(res,remote,site)
    }
  }

  function dispatch(req,res) {
    return route(req,res).catch(err=>{
      if(res.destroyed || res.signal?.aborted)return
      if(err.code==='RELAY_ROUTE_CHANGED')return settings().external?disconnected(res):changedRoute(res)
      report('local','transport',0)
      localError(res,err.message==='body_too_large'?413:502,'Upstream connection interrupted.')
    })
  }
  const server=http.createServer({requestTimeout:120000,headersTimeout:15000},(req,res)=>{
    res.once('finish',()=>{if(!server.listening)req.socket.end()})
    dispatch(req,res)
  })
  server.on('listening',()=>{host='127.0.0.1:'+(bridgePort || server.address().port)})
  server.on('clientError',(_err,socket)=>socket.destroy())
  const tunnels=new Set(),connections=new Map()
  // A failed upgrade says nothing about HTTP availability. Keep it local
  // to this exact site configuration, with no retained keys after a reload.
  const retrySocket=new WeakMap()
  server.closeIdleModels=()=>{for(const close of connections.values())close(false)}

  async function upgradeModel(req,socket,head,reject) {
    const source=req.headers,account=source['chatgpt-account-id']
    let cfg=settings()
    const meta=switchableTurn(source,false,cfg.codexIm)
    if(!connect || !meta || source['sec-websocket-protocol'] || cfg.external || signedOut(cfg))
      return reject(426)
    const token=source.authorization.slice(7)
    if(!cfg.unavailable && !cfg.officialWebSocket && !cfg.providers.some(p=>p.webSocket && independent(p,token)))return reject(426)
    catalog.sync(cfg)
    const hint=source['x-codex-routing-hint']
    const slug=meta.model??(hint?.startsWith('model=')?hint.slice(6):undefined)
    function single() {
      if(socket.destroyed)return
      // An HTTP response arrives too late to set the local upgrade headers.
      const hints={}
      catalog.hint(hints,false,source)
      bridgeHttp({req,socket,head,connections,dispatch,hints,slug})
    }
    if(!slug || cfg.unavailable)return single()
    const alias=isAlias(slug)?slug:undefined
    const mode=cfg.mode,auto=!alias && mode==='auto',path='/responses'
    const eligible=p=>backup(p,token)
    // Manual-only WebSockets must not make an HTTP-only automatic route
    // wait for quota twice (once here, then again on the HTTP request).
    if(!cfg.officialWebSocket && !cfg.providers.some(p=>p.webSocket && (auto?eligible(p):p.key)))
      return single()
    if(classify({model:slug})!=='inference')return reject(426)
    const route=alias && catalog.routes.get(slug)
    if(alias && !route)return single()
    const model=route?.model??slug
    const backups=s=>s.providers.filter(eligible)
    // null selects the subscription, undefined defers to HTTP for the
    // existing pending/reserve response. Never skip an HTTP-only site.
    function destination(s) {
      if(alias)return route.site??null
      if(s.mode!==mode)return
      if(!auto)return s.mode==='official'?null:s.providers.find(p=>p.id===s.mode)
      const sites=backups(s)
      if(!s.strictReserve && !sites.length)return null
      switch(autoRoute(account,model,sites.length)) {
        case 'official':return null
        case 'paid': {
          const first=readySites(sites,model,path)[0]
          // The WS handshake has no input. Let HTTP distinguish a compacted
          // history from an ordinary turn while this choice is ambiguous.
          if(availability.paused(model,'/responses/compact').some(p=>p.id===first.id))return
          return first
        }
      }
    }
    // Bind the handshake before Codex can fall back to HTTP. A speculative
    // connection may not supply a turn ID until the first generation.
    let handshakeState
    function bindHandshake(turn) {
      if(!handshakeState || !turn?.turn_id)return
      remember(turnKey(account,turn,source),site?siteBinding(site):OFFICIAL,handshakeState)
      handshakeState=null
    }
    const prepare=turn=>{
      bindHandshake(turn)
      const s=auto?settings():cfg
      return active(account,auto && s.mode==='auto' && (s.strictReserve || s.providers.some(eligible)),model,path)
    }
    if(auto) {
      await prepare()
      cfg=settings()
      if(cfg.mode!=='auto' || socket.destroyed)return single()
    }
    const site=destination(cfg)
    if(site===undefined || (site?.compactTarget==='auto' && !route?.direct))return single()
    const compactHttp=site && (site.compactEndpoint || (site.compactTarget && !route?.direct))
    // A new compaction can use a known native route. Let normal HTTP
    // routing select the destination when compaction has its own policy.
    if(meta.request_kind==='compaction' && (compactHttp || (site && auto)))return single()
    const binding=site??cfg
    if(retrySocket.get(binding)>quota.now())return single()
    const allowed=(retry=false)=>{
      const s=settings()
      if(socket.destroyed || s.external || s.unavailable || signedOut(s) ||
         (source.originator==='codex-im' && !s.codexIm))return false
      if(!site)return s.officialWebSocket===true && (alias?s.officialModels?.includes(model):destination(s)===null)
      const p=alias?s.providers.find(p=>p.id===site.id):destination(s)
      return p && p.id===site.id && p.baseUrl===site.baseUrl && p.key===site.key &&
        p.compactTarget===site.compactTarget && !!p.compactEndpoint===!!site.compactEndpoint &&
        (!retry || s.login!=='chatgpt' || quota.verified(account)) &&
        independent(p,token) && p.webSocket===true && (!alias || p.models?.includes(model))
    }
    if(!allowed() || (site && (!await authorize(account) || !allowed())))return single()
    const headers=site?relayHeaders(source,cfg.providers,alias,model):officialHeaders(source,alias,model)
    if(site)headers.authorization='Bearer '+site.key
    // Only carry a routing hint back to a known binding of this turn.
    const saved=turns.get(turnKey(account,meta,source))?.get(site?siteBinding(site):OFFICIAL)
    if(saved)headers[TURN_STATE]=saved
    else delete headers[TURN_STATE]
    const abort=new AbortController()
    socket.once('close',()=>abort.abort())
    let upstream
    try {
      upstream=await connect({url:(site?.baseUrl??OFFICIAL)+'/responses',headers,allowed,signal:abort.signal})
    } catch {
      if(allowed())retrySocket.set(binding,quota.now()+60)
      return single()
    }
    if(!allowed()){upstream.peer.terminate();return single()}
    handshakeState=upstream.headers[TURN_STATE]
    bindHandshake(meta)
    catalog.hint(upstream.headers,!site,source)
    if(!site && quota.observeHeaders(account,model,upstream.headers))changed()

    // Only Codex can rebuild a delta as a full request. On a confirmed,
    // unbilled refusal, change the routing decision before asking it to
    // reconnect. A route change alone never authorizes replay.
    function refused(event,status,canMove) {
      const s=settings()
      if(s.external || s.unavailable || signedOut(s))return false
      if(!site) {
        if(status && ![200,402,403,429].includes(status))return false
        const meter=event.headers?.['x-codex-active-limit']??upstream.headers['x-codex-active-limit']
        if(!quotaRefusal(event,account,model,meter))return false
        report('official','quota',status||429)
        return canMove && s.mode==='auto' && !!destination(s)
      }
      if(!canMove || !allowed() || readySites(backups(s),model,path).length<2)return false
      const hold=rejection(status,event,false)
      if(!hold)return false
      availability.mark(site,model,path,hold)
      report(site.id,'rejected',status)
      const next=destination(s)
      return next && next.id!==site.id
    }
    const destinationKey=site?siteBinding(site):OFFICIAL
    bridgeResponses({req,socket,head,...upstream,slug,model,site,allowed,connections,compactHttp,
      turnState:turn=>turns.get(turnKey(account,turn,source))?.get(destinationKey),
      ownerDelay:(turn,headers)=>ownerDelay(turnKey(account,turn,source),destinationKey,model,headers),
      prepareHistory:(body,thread)=>history.prepare(body,account,destinationKey,thread??source['thread-id']),
      authorize:()=>authorize(account),active:prepare,auto,refused,
      observe:event=>{if(quota.observeEvent(account,model,event))changed()},
      report:(kind,code)=>report(site?.id??'official',kind,code,kind==='ws'?routeLabel(mode,alias):undefined)})
  }
  server.on('upgrade',(req,socket,head)=>{
    socket.on('error',()=>socket.destroy())
    const reject=status=>socket.end('HTTP/1.1 '+status+' '+(http.STATUS_CODES[status]||'Error')+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    const url=endpoint(req)
    if(!url || req.method!=='GET' || req.headers.upgrade?.toLowerCase()!=='websocket')return reject(404)
    tunnels.add(socket)
    socket.once('close',()=>tunnels.delete(socket))
    if(url.path==='/responses' && switchableTurn(req.headers,true)) {
      // Only handshake failures can request HTTP fallback, before inference.
      upgradeModel(req,socket,head,reject).catch(()=>reject(503))
      return
    }
    const allowed=()=>{
      const s=settings()
      return !s.external && !s.unavailable && !signedOut(s)
    }
    if(!allowed() || !chatAuth(req.headers))return reject(403)
    if(url.path==='/responses' && aliasHint(req.headers))return reject(426)
    const abort=new AbortController()
    socket.once('close',()=>abort.abort())
    const headers={...officialHeaders(req.headers),connection:'Upgrade',upgrade:'websocket'}
    send({url:OFFICIAL+url.suffix,method:'GET',upgrade:true,headers,allowed,signal:abort.signal}).then(r=>{
      if(!r.socket){r.stream.destroy();return reject(r.status)}
      const peer=r.socket
      if(socket.destroyed || !allowed()){peer.destroy();socket.destroy();return}
      if(url.path==='/responses')officialHint(r.headers)
      peer.on('error',()=>peer.destroy())
      peer.once('close',()=>socket.destroy())
      socket.once('close',()=>peer.destroy())
      const fields=Object.entries(publicHeaders(r.headers,true)).map(([k,v])=>k+': '+v+'\r\n').join('')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'+fields+'\r\n')
      if(r.head.length)socket.write(r.head)
      if(head.length)peer.write(head)
      peer.pipe(socket).pipe(peer)
    }).catch(()=>reject(502))
  })
  server.closeTunnels=(drain=false)=>{
    for(const socket of tunnels) {
      if(drain && connections.has(socket))connections.get(socket)(true)
      else socket.destroy()
    }
  }
  return server
}
