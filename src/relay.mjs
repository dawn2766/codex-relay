import http from 'node:http'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { limitError } from './quota.mjs'
import { Availability } from './availability.mjs'
import { deliveryError } from './transport.mjs'
import { readBody, decode, parseJSON, officialHeaders, relayBody, relayHeaders, desktopAgent, cacheKey,
  publicHeaders, inspectStream, isInference, observeFrames } from './protocol.mjs'

const OFFICIAL = 'https://chatgpt.com/backend-api/codex'
const failure = (res, status, reason) => {
  if (res.destroyed) return
  if (res.headersSent) { res.destroy(); return }
  res.writeHead(status, {'content-type':'application/json','cache-control':'no-store'})
  res.end(JSON.stringify({error:{type:'codex_relay_error',message:reason}}))
}
const rejectRelay = (r,reason) => failure(r,400,'CodexRelay: '+reason)
const disconnected = res => rejectRelay(res,'Relay is disconnected. Reload the conversation with its original provider or start a new one with the selected provider.')
const isSSE = h => /^text\/event-stream\b/i.test(h['content-type']||'')

async function forward(res, remote, official, bytes, leader) {
  const {status,headers,stream} = remote
  res.writeHead(status,publicHeaders(headers,official))
  if (bytes) { res.end(bytes); return }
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
    const bytes = await readBody(stream, status >= 400 ? 2*1024*1024 : undefined)
    const json = parseJSON(bytes)
    return {bytes, error:status >= 400 || json?.error ? json : null, json}
  }
  const leader = await inspectStream(onEvent ? observeFrames(stream,onEvent) : stream)
  return {leader,error:leader.error}
}
function refusal(status, error, compact) {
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
  if ([401,402,403,408,409,422,429].includes(status) || status >= 500 ||
      /model.{0,100}(not|unavailable|unsupported|doesn.t)|unsupported[_ -]?model|no available|invalid[_ -]?model|rate.limit|quota|usage.limit|overloaded|不支持|无可用/i.test(detail))
    return 'failed'
  return 'input'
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
  const withoutCacheKey=new WeakSet()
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
    const raw = await readBody(req)
    const account = req.headers['chatgpt-account-id']
    const {mode,providers,strictReserve,login,external} = settings()
    if(external)return disconnected(res)
    // An API-key session can outlive a client configuration reload. Do not
    // submit its token to a ChatGPT backend or a configured intermediary.
    const modelRequest=req.method==='POST' && (path==='/responses' || path==='/responses/compact')
    const mismatched=modelRequest && login && req.headers.authorization && !account
    if(login==='api' || login==='signedOut' || mismatched) {
      if(mismatched && login==='chatgpt')await active(undefined,true,undefined,path)
      report('local','login',0)
      return rejectRelay(res,'This entry requires ChatGPT sign-in. Restore direct access and reload this conversation.')
    }
    const compact = path === '/responses/compact'
    let body
    if (modelRequest) {
      // Failure to parse a new wire format must never route it to a third party.
      try { body = parseJSON(await decode(raw,req.headers['content-encoding'])) } catch {}
    }
    const eligible = isInference(path,req.method,req.headers,body)
    const auto = mode === 'auto'
    const selected = providers.filter(p => p.key && (auto || p.id === mode))
    // Wait for a fresh read after cold start, inactivity, or a reset. An
    // already-running paid request is never migrated to another upstream.
    const model=body?.model
    if (eligible) await active(account,auto && (!!strictReserve || selected.length>0),model,path)
    if(signal.aborted)return
    const current=settings()
    if(current.external)return disconnected(res)
    if(eligible && ['api','signedOut'].includes(current.login)) {
      report('local','login',0)
      return rejectRelay(res,'ChatGPT sign-in is required. Please reload after signing in.')
    }
    const decision=quota.decision(account,model)
    if(eligible && auto && decision && strictReserve && !selected.length) {
      report('local','reserve',0)
      return rejectRelay(res,'Reserve protected. Add a working site or select official mode.')
    }
    const official = !eligible || mode === 'official' || (auto && (!selected.length || !decision))

    if (official) {
      const allowed=()=>{
        const latest=settings()
        return !latest.external && !['api','signedOut'].includes(latest.login)
      }
      const remote = await send({url:OFFICIAL+suffix,method:req.method,
        headers:officialHeaders(req.headers),body:raw,signal,allowed})
      if (!eligible) return forward(res,remote,true)
      quota.observeHeaders(account,model,remote.headers)
      report('official','http',remote.status)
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
      const until = [200,402,403,429].includes(remote.status) && limitError(first.error,quota.now())
      if (until) {
        if(!observedLimit)quota.denied(account,until,model)
        report('official','quota',remote.status)
      }
      if (!until || !auto || !selected.length || !allowed() || settings().mode !== mode)
        return forward(res,remote,true,first.bytes,first.leader)
      remote.stream.destroy()
    }

    if (!selected.length) return rejectRelay(res,'No independent API key available.')
    if (!await authorize(account)) {
      report('local','account',0)
      return rejectRelay(res,'Cannot verify that the desktop account is active.')
    }
    function encode(cache) {
      const payload=relayBody(body,compact,cache)
      if (payload.includes(req.headers.authorization.slice(7)) ||
          providers.some(p=>p.key?.length>=12 && payload.includes(p.key)) ||
          (account.length >= 12 && payload.includes(account))) throw new Error('nested_credentials')
      return payload
    }
    const agent=desktopAgent(req.headers,body,providers)
    const order = []
    for (const site of selected) {
      if (signal.aborted) return
      // Re-check the current allowlist before each disclosure.
      const allowed=()=>{
        const latest=settings()
        return !latest.external && (!latest.login || (latest.login==='chatgpt' && quota.verified(account))) &&
          latest.mode===mode && (!auto || !!quota.decision(account,model)) &&
          latest.providers.some(p => p.id===site.id && p.baseUrl===site.baseUrl && p.key===site.key)
      }
      if (!allowed())return rejectRelay(res,'Settings changed. Please retry.')
      const finish=availability.begin(site,model,path,!auto)
      if(!finish) {order.push(site.id+' (cooldown)');continue}
      const cache=!compact && !withoutCacheKey.has(site) && cacheKey(prefix,site,body,req.headers)
      let payload
      try {payload=encode(cache)}
      catch {
        finish('cancel')
        report('local','context',0)
        return rejectRelay(res,'Replay requires complete input without linked credentials. Use official mode.')
      }
      let remote, first
      try {
        const submit=bytes=>send({url:site.baseUrl+path,method:'POST',headers:relayHeaders(site.key,agent),body:bytes,signal,independent:true,allowed})
        remote = await submit(payload)
        // Only a parameter-level rejection can negotiate this optional field.
        // Never replay a 2xx, ambiguous delivery, or partially consumed stream.
        if(cache && [400,422].includes(remote.status)) {
          first=await peek(remote)
          if(rejectsCacheKey(first.error)) {
            withoutCacheKey.add(site)
            if(signal.aborted){finish('cancel');return}
            if(!allowed()){finish('cancel');return rejectRelay(res,'Settings changed. Please retry.')}
            remote=first=undefined
            payload=encode()
            remote=await submit(payload)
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
        const {reason,unsent}=deliveryError(err,!!remote)
        finish(signal.aborted?'cancel':unsent?'failed':'uncertain')
        if (signal.aborted) return
        const stage=unsent?'connect':remote?'response':'sent'
        report(site.id,'connection',0)
        order.push(site.id+' ('+stage+': '+reason+')')
        if(!unsent) return rejectRelay(res,order.join(', ')+'. Delivery uncertain; stopped to avoid duplicate charges.')
        continue
      }
      const status = remote.status
      const invalid = status < 200 || status >= 300 || first.error ||
        (body.stream && !compact && !isSSE(remote.headers)) ||
        (compact && (!Array.isArray(first.json?.output) || !first.json.output.length))
      if (invalid) {
        remote.stream.destroy()
        const cause=refusal(status,first.error,compact)
        finish(cause,status,remote.headers['retry-after'])
        report(site.id,'rejected',status)
        order.push(site.id+' ('+status+')')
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
