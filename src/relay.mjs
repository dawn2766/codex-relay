import http from 'node:http'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { limitError } from './quota.mjs'
import { Availability } from './availability.mjs'
import { deliveryError } from './transport.mjs'
import { readBody, decode, parseJSON, officialHeaders, preparePayload, relayHeaders, desktopAgent, cacheRoute,
  publicHeaders, inspectStream, hasOutput, desktopRequest, isInference, observeFrames } from './protocol.mjs'

const OFFICIAL = 'https://chatgpt.com/backend-api/codex'
const failure = (res, status, reason) => {
  if (res.destroyed) return
  if (res.headersSent) { res.destroy(); return }
  // Local refusals can precede the upload. Never reuse a connection with
  // an unfinished body, especially while the entry is being removed.
  res.writeHead(status, {'content-type':'application/json','cache-control':'no-store',connection:'close'})
  res.end(JSON.stringify({error:{type:'codex_relay_error',message:reason}}))
}
const rejectRelay = (r,reason) => failure(r,400,'CodexRelay: '+reason)
const disconnected = res => rejectRelay(res,'Relay is disconnected. Reload the conversation with its original provider or start a new one with the selected provider.')
const isSSE = h => /^text\/event-stream\b/i.test(h['content-type']||'')

async function forward(res, remote, official, bytes, leader) {
  const {status,headers,stream} = remote
  res.writeHead(status,publicHeaders(headers,official))
  if (bytes) { res.end(bytes); return }
  res.flushHeaders()
  const withHead = async function* () {
    yield* leader.head
    yield* leader.it
  }
  await pipeline(leader ? Readable.from(withHead()) : stream, res)
}

// The first substantive SSE event commits the stream. Never retry a request
// after exposing tokens, tool calls, or other output to Codex.
async function peek(remote,onEvent) {
  const {status,headers,stream} = remote
  if (status >= 400 || !isSSE(headers)) {
    let bytes
    if(onEvent) {
      // Only small official JSON errors can trigger a switch. Large JSON
      // replies, including compaction results, continue as the original stream.
      const head=[],it=stream[Symbol.asyncIterator]()
      let size=0
      for (;;) {
        const {value,done}=await it.next()
        if(done)break
        head.push(value)
        size+=value.length
        if(size>=64*1024)return {leader:{head,it}}
      }
      bytes=Buffer.concat(head,size)
    } else bytes=await readBody(stream,status>=400?2*1024*1024:undefined)
    const json = parseJSON(bytes)
    return {bytes, error:status >= 400 || json?.error ? json : null, json}
  }
  const leader = await inspectStream(onEvent ? observeFrames(stream,onEvent) : stream)
  return {leader,error:leader.error}
}
function refusal(status, error, compact) {
  // Timeouts, conflicts and server errors may follow a completed inference.
  // A malformed success is equally ambiguous, even if the stream was empty.
  if(status===408 || status===409 || (status>=500 && status!==501) ||
    (status<300 && !error))return 'uncertain'
  const e = error?.response?.error ?? error?.error ?? error
  const detail=[e?.code,e?.type,e?.message].join(' ').slice(0,2048)
  if([404,405,501].includes(status) ||
      /model.{0,100}(not.found|not.supported|unsupported|doesn.t.exist)|unsupported[_ -]?model|模型不存在/.test(detail.toLowerCase()) ||
      (compact && [400,422].includes(status) && /unsupported|not.supported|unknown.endpoint|不支持/i.test(detail)))
    return 'unsupported'
  // Context limits depend on the size and exact input of this conversation.
  // A rejection can try the next site, but must not penalize shorter requests.
  if(status===413 || /context_length_exceeded|context.window.exceeded|invalid_encrypted_content|unsupported_tool|上下文长度/i.test(detail))
    return 'context'
  if ([401,402,403,429].includes(status) ||
      /^(?:model_unavailable|invalid_model|rate_limit_exceeded|insufficient_quota|usage_limit_(?:reached|exceeded))$/i.test(e?.code))
    return 'failed'
  return status<300?'uncertain':'input'
}

const uncertain=(res,order)=>rejectRelay(res,order.join(', ')+'. Delivery uncertain. Stopped to avoid duplicate charges.')

// One 502 lets Codex resume the turn itself. Its HTTP and stream retries
// can stack, so a second ambiguous reset of this input must stop the loop.
// Hash only on failure. No request, client identifier or key is retained.
function allowRecovery(recent,now,account,path,bytes) {
  // Request IDs can be per-thread or per-attempt. Use the actual payload
  // to distinguish a retry from a new turn or a later tool step.
  const key=createHash('sha256').update(JSON.stringify([account,path])).update(bytes).digest('hex')
  if(recent.get(key)>now)return false
  recent.delete(key)
  if(recent.size>=256)recent.delete(recent.keys().next().value)
  recent.set(key,now+120)
  return true
}

function rejectsCacheKey(error) {
  // Some Responses gateways use a structured validation error for HTTP 422.
  if(Array.isArray(error?.detail)) {
    const [issue]=error.detail
    return error.detail.length===1 && issue?.type==='extra_forbidden' &&
      Array.isArray(issue.loc) && issue.loc.length===2 && issue.loc[0]==='body' && issue.loc[1]==='prompt_cache_key'
  }
  const e=error?.error??error
  if(e?.param && e.param!=='prompt_cache_key')return false
  if(e?.param && ['unsupported_parameter','unknown_parameter'].includes(e.code))return true
  const message=typeof e?.message==='string'?e.message.slice(0,512):''
  return /\b(?:unsupported|unknown|unrecognized|unexpected) (?:parameter|field|argument)[:\s'"`]*prompt_cache_key\b|\bprompt_cache_key\b['"`\s:]*(?:is )?not supported\b/i.test(message)
}

export function createRelay({prefix,quota,settings,send,report=()=>{},active=()=>{},authorize=async()=>true,bridgePort,
  changed=()=>{},availability=new Availability(()=>quota.now())}) {
  if (!/^\/[0-9a-f]{32,64}\/codex$/.test(prefix)) throw new Error('bad_prefix')
  const recentResets=new Map()
  let host = ''
  function check(req) {
    return !!host && req.headers.host === host && !req.headers.origin && !req.headers['sec-fetch-site']
      && req.url.startsWith(prefix+'/') && (bridgePort ? req.socket.remoteAddress == null : req.socket.remoteAddress === '127.0.0.1')
  }
  async function route(req,res) {
    if (!check(req)) return failure(res,404,'Not found')
    const suffix = req.url.slice(prefix.length)
    const path = suffix.split('?')[0]
    if (!['POST','GET','HEAD','DELETE','PUT','PATCH'].includes(req.method) ||
      !/^\/[a-z0-9_./:-]+$/i.test(path) || path.includes('..') || path.includes('//'))
      return failure(res,400,'Invalid endpoint')
    const abort = new AbortController()
    res.once('close', () => { if (!res.writableFinished) abort.abort() })
    const signal = abort.signal
    const account = req.headers['chatgpt-account-id']
    const {mode,providers,strictReserve,login,external,unavailable} = settings()
    if(external)return disconnected(res)
    if(unavailable)return rejectRelay(res,'Cannot read the Codex configuration. Check config.toml and retry.')
    // An API-key session can outlive a client configuration reload. Do not
    // submit its token to a ChatGPT backend or a configured intermediary.
    const modelRequest=req.method==='POST' && (path==='/responses' || path==='/responses/compact')
    const mismatched=modelRequest && login && req.headers.authorization && !account
    if(login==='api' || login==='signedOut' || mismatched) {
      if(mismatched && login==='chatgpt')await active(undefined,true,undefined,path)
      report('local','login',0)
      return rejectRelay(res,'This entry requires ChatGPT sign-in. Restore direct access and reload this conversation.')
    }
    const desktop=modelRequest && desktopRequest(req.headers)
    const auto = mode === 'auto'
    const selected = !desktop || mode==='official'?[]:
      providers.filter(p => p.key && p.key!==req.headers.authorization.slice(7) && (auto || p.id===mode))
    const allowedOfficial=()=>{
      const latest=settings()
      return !latest.external && !latest.unavailable && !['api','signedOut'].includes(latest.login)
    }
    const submitOfficial=(body,passthrough=true)=>send({url:OFFICIAL+suffix,method:req.method,
      headers:officialHeaders(req.headers),body,signal,allowed:allowedOfficial,passthrough})

    // No routing decision is possible. Stream both directions without parsing
    // the transcript, changing the encoding or holding back the first event.
    if(!desktop || mode==='official' || (auto && !strictReserve && !selected.length)) {
      if(desktop)await active(account,false,undefined,path)
      if(signal.aborted)return
      const remote=await submitOfficial(req)
      if(desktop) {
        quota.observeHeaders(account,undefined,remote.headers)
        report('official','http',remote.status)
      }
      return forward(res,remote,true)
    }
    // Only potential paid requests need a replayable, complete input.
    const raw=await readBody(req)
    let body
    try {body=parseJSON(await decode(raw,req.headers['content-encoding']))} catch {}
    if(signal.aborted)return
    if(!isInference(req.headers,body))return forward(res,await submitOfficial(raw),true)
    const {model}=body
    await active(account,auto,model,path)
    if(signal.aborted)return
    const current=settings()
    if(current.external || current.unavailable)return disconnected(res)
    if(['api','signedOut'].includes(current.login)) {
      report('local','login',0)
      return rejectRelay(res,'ChatGPT sign-in is required. Please reload after signing in.')
    }
    const decision=quota.decision(account,model)
    if(auto && decision && strictReserve && !selected.length) {
      report('local','reserve',0)
      return rejectRelay(res,'Reserve protected. Add a working site or select official mode.')
    }
    if (auto && !decision) {
      const remote=await submitOfficial(raw,!selected.length)
      quota.observeHeaders(account,model,remote.headers)
      report('official','http',remote.status)
      if(!selected.length || ![200,402,403,429].includes(remote.status))return forward(res,remote,true)
      let observedLimit=false
      const first = await peek(remote,event=>{
        if(quota.observeEvent(account,model,event))changed()
        // A late refusal changes only future requests. Never replay output.
        if(['response.failed','error'].includes(event.type)) {
          const until=limitError(event,quota.now())
          if(until) {
            observedLimit=true
            quota.denied(account,until,model)
            changed()
          }
        }
      })
      const until = !hasOutput(first.json) && limitError(first.error,quota.now())
      if (until) {
        if(!observedLimit)quota.denied(account,until,model)
        report('official','quota',remote.status)
      }
      if (!until || !allowedOfficial() || settings().mode !== mode)
        return forward(res,remote,true,first.bytes,first.leader)
      remote.stream.destroy()
    }

    return paid(req.headers,res,{mode,providers,selected,body,path,signal})
  }

  async function paid(headers,res,{mode,providers,selected,body,path,signal}) {
    const account=headers['chatgpt-account-id']
    const auto=mode==='auto', compact=path==='/responses/compact'
    const {model}=body
    if (signal.aborted)return
    if (!selected.length) return rejectRelay(res,'No independent API key available.')
    if (!await authorize(account)) {
      report('local','account',0)
      return rejectRelay(res,'Cannot verify that the desktop account is active.')
    }
    let encode
    const agent=desktopAgent(headers,body,providers)
    const order = []
    for (const site of selected) {
      if (signal.aborted) return
      // Re-check the current allowlist before each disclosure.
      const allowed=()=>{
        const latest=settings()
        return !latest.external && !latest.unavailable && (!latest.login || (latest.login==='chatgpt' && quota.verified(account))) &&
          latest.mode===mode && (!auto || !!quota.decision(account,model)) &&
          latest.providers.some(p => p.id===site.id && p.baseUrl===site.baseUrl && p.key===site.key)
      }
      if (!allowed())return rejectRelay(res,'Settings changed. Please retry.')
      const attempt=availability.begin(site,model,path,!auto)
      if(!attempt) {order.push(site.id+' (cooldown)');continue}
      const {finish}=attempt
      const grouping=compact?undefined:cacheRoute(prefix,site,body,headers)
      let cache=attempt.acceptsCacheKey && grouping?.key
      try {encode??=preparePayload(body,compact,headers,providers)}
      catch {
        finish('cancel')
        report('local','context',0)
        return rejectRelay(res,'Replay requires complete input without linked credentials. Use official mode.')
      }
      let remote, first
      try {
        const submit=()=>send({url:site.baseUrl+path,method:'POST',headers:relayHeaders(site.key,agent,grouping),
          body:encode(cache),signal,independent:true,allowed})
        remote = await submit()
        // Only a parameter-level rejection can negotiate this optional field.
        // Never replay a 2xx, ambiguous delivery, or partially consumed stream.
        if(cache && [400,422].includes(remote.status)) {
          first=await peek(remote)
          if(!hasOutput(first.json) && rejectsCacheKey(first.error)) {
            attempt.rejectCacheKey()
            if(signal.aborted){finish('cancel');return}
            if(!allowed()){finish('cancel');return rejectRelay(res,'Settings changed. Please retry.')}
            remote=first=undefined
            cache=undefined
            remote=await submit()
          }
        }
        if (remote.status >= 300 && remote.status < 400) {
          remote.stream.destroy()
          finish('failed')
          report(site.id,'redirect',remote.status)
          order.push(site.id+' (redirect blocked)')
          continue
        }
        first ??= await peek(remote)
        if(first.leader?.incomplete)throw Object.assign(new Error('empty_stream'),{code:'ERR_STREAM_PREMATURE_CLOSE'})
      } catch (err) {
        remote?.stream.destroy()
        if(err.code==='RELAY_ROUTE_CHANGED') {
          finish('cancel')
          return rejectRelay(res,'Settings changed. Please retry.')
        }
        const {reason,unsent,partial}=deliveryError(err,!!remote)
        const incomplete=unsent || partial
        if (signal.aborted) {finish('cancel');return}
        const reset=!remote ? err.resetBeforeReply :
          remote.status===200 && !compact && body.stream===true && isSSE(remote.headers) && err.resetBeforeOutput
        const recoverable=reset && !incomplete && allowed()
        // Recreate the exact bytes only on reset, avoiding a second retained
        // copy of the transcript while waiting for the first SSE result.
        if(recoverable && allowRecovery(recentResets,quota.now(),account,path,encode(cache))) {
          // Do not cool down the site or replay a possibly billed POST.
          // A client retry is a new request with all checks applied again.
          finish('cancel')
          report(site.id,'retry',0)
          return failure(res,502,'Upstream connection reset before output.')
        }
        finish(incomplete?'failed':'uncertain')
        const stage=unsent?'connect':partial?'upload':remote?'response':'sent'
        report(site.id,incomplete?'connection':'uncertain',0)
        if(recoverable)return rejectRelay(res,site.id+' 连续两次在回复前断开。已停止重试，请先核对站点计费记录。')
        order.push(site.id+' ('+stage+': '+reason+')')
        if(!incomplete) return uncertain(res,order)
        continue
      }
      const status = remote.status
      const streaming=body.stream===true && !compact
      const invalid = status < 200 || status >= 300 || first.error || (streaming
        ? !isSSE(remote.headers)
        : !Array.isArray(first.json?.output) || (compact && !first.json.output.length))
      if (invalid) {
        remote.stream.destroy()
        const cause=hasOutput(first.json)?'uncertain':refusal(status,first.error,compact)
        finish(cause,status,remote.headers['retry-after'])
        report(site.id,cause==='uncertain'?'uncertain':'rejected',status)
        order.push(site.id+' ('+status+')')
        if (cause==='uncertain') return uncertain(res,order)
        if (cause!=='input') continue
        break
      }
      finish('ok')
      report(site.id,'http',status)
      // Capture upstream failure before pipeline closes the client response
      // and the close handler marks its signal aborted.
      let interrupted=false
      remote.stream.once('error',()=>{interrupted=!signal.aborted})
      try { return await forward(res,remote,false,first.bytes,first.leader) }
      catch {
        if(interrupted || !signal.aborted) {
          finish('uncertain')
          report(site.id,'connection',0)
        }
        if(!res.destroyed)res.destroy()
        return
      }
    }
    if(order.length && order.every(item=>item.endsWith('(cooldown)')))report('local','cooldown',0)
    // Never expose upstream error bodies, ChatGPT-like 401s, or quota headers
    // from another provider to the signed-in client.
    rejectRelay(res,'No successful response for the original model. '+order.join(', '))
  }

  const server = http.createServer({requestTimeout:120000,headersTimeout:15000}, (req,res) => {
    // A reply that was active when close() ran no longer needs keep-alive.
    res.once('finish',()=>{if(!server.listening)req.socket.end()})
    route(req,res).catch(err => {
      if (!res.destroyed) {
        if(err.code==='RELAY_ROUTE_CHANGED')return disconnected(res)
        report('local','transport',0)
        failure(res,err.message === 'body_too_large' ? 413 : 502,'CodexRelay upstream connection interrupted')
      }
    })
  })
  server.on('listening', () => { host = '127.0.0.1:'+(bridgePort || server.address().port) })
  server.on('upgrade',(req,socket) => {
    // Codex handles 426 by retrying over HTTP with the full local transcript.
    const status = check(req) && req.url.split('?')[0] === prefix+'/responses'
      ? '426 Upgrade Required' : '404 Not Found'
    socket.end('HTTP/1.1 '+status+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  })
  server.on('clientError',(_err,socket) => socket.destroy())
  return server
}
