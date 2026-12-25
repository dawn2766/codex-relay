import http from 'node:http'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { limitError } from './quota.mjs'
import { readBody, decode, parseJSON, officialHeaders, relayBody, relayHeaders,
  publicHeaders, inspectStream, isInference } from './protocol.mjs'

const OFFICIAL = 'https://chatgpt.com/backend-api/codex'
const failure = (res, status, reason) => {
  if (res.destroyed) return
  if (res.headersSent) { res.destroy(); return }
  res.writeHead(status, {'content-type':'application/json','cache-control':'no-store'})
  res.end(JSON.stringify({error:{type:'codex_relay_error',message:reason}}))
}
const rejectRelay = (r,reason) => failure(r,400,'CodexRelay: '+reason)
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
async function peek(remote) {
  const {status,headers,stream} = remote
  if (status >= 400 || !isSSE(headers)) {
    const bytes = await readBody(stream, status >= 400 ? 2*1024*1024 : undefined)
    const json = parseJSON(bytes)
    return {bytes, error:status >= 400 || json?.error ? json : null, json}
  }
  const leader = await inspectStream(stream)
  return {leader,error:leader.error}
}
function retryable(status, error) {
  const e = error?.response?.error ?? error?.error ?? error
  if ([401,402,403,404,408,409,422,429].includes(status) || status >= 500) return true
  return /model.{0,100}(not|unavailable|unsupported|doesn.t)|unsupported[_ -]?model|no available|invalid[_ -]?model|rate.limit|quota|usage.limit|overloaded|不支持|无可用|模型不存在/i
    .test([e?.code,e?.type,e?.message].join(' '))
}

export function createRelay({prefix,quota,settings,send,report=()=>{},active=()=>{},authorize=async()=>true,bridgePort}) {
  if (!/^\/[0-9a-f]{32,64}\/codex$/.test(prefix)) throw new Error('bad_prefix')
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
    const {mode,providers} = settings()
    const compact = path === '/responses/compact'
    let body
    if (req.method === 'POST' && (path === '/responses' || compact)) {
      // Failure to parse a new wire format must never route it to a third party.
      try { body = parseJSON(await decode(raw,req.headers['content-encoding'])) } catch {}
    }
    const eligible = isInference(path,req.method,req.headers,body)
    const auto = mode === 'auto'
    const selected = providers.filter(p => p.key && (auto || p.id === mode))
    // Wait for a fresh read after cold start, inactivity, or a reset. An
    // already-running paid request is never migrated to another upstream.
    if (eligible) await active(account,auto && selected.length>0)
    if(signal.aborted)return
    const decision=quota.decision(account)
    const official = !eligible || mode === 'official' || (auto && (!selected.length || !decision))

    if (official) {
      const remote = await send({url:OFFICIAL+suffix,method:req.method,
        headers:officialHeaders(req.headers),body:raw,signal})
      if (!eligible) return forward(res,remote,true)
      report('official','http',remote.status)
      const first = await peek(remote)
      const until = [200,402,403,429].includes(remote.status) && limitError(first.error)
      if (until) {
        quota.denied(account,until)
        report('official','quota',remote.status)
      }
      if (!until || !auto || !selected.length || settings().mode !== mode)
        return forward(res,remote,true,first.bytes,first.leader)
      remote.stream.destroy()
    }

    if (!selected.length) return rejectRelay(res,'No independent API key available.')
    if (!await authorize(account)) {
      report('local','account',0)
      return rejectRelay(res,'Cannot verify that the desktop account is active.')
    }
    let payload
    try {
      payload = relayBody(body,compact)
      if (payload.includes(req.headers.authorization.slice(7)) ||
          providers.some(p=>p.key?.length>=12 && payload.includes(p.key)) ||
          (account.length >= 12 && payload.includes(account))) throw new Error('nested_credentials')
    }
    catch {
      report('local','context',0)
      return rejectRelay(res,'Replay requires complete input without linked credentials. Use official mode.')
    }
    const order = []
    for (const site of selected) {
      if (signal.aborted) return
      // Re-check the current allowlist before each disclosure.
      const latest = settings()
      if (latest.mode !== mode || (auto && decision && !quota.decision(account)) ||
          !latest.providers.some(p => p.id===site.id && p.baseUrl===site.baseUrl && p.key===site.key))
        return rejectRelay(res,'Settings changed. Please retry.')
      let remote, first
      try {
        remote = await send({url:site.baseUrl+path,method:'POST',headers:relayHeaders(site.key),body:payload,signal})
        if (remote.status >= 300 && remote.status < 400) {
          remote.stream.destroy()
          report(site.id,'redirect',remote.status)
          order.push(site.id+' (redirect blocked)')
          continue
        }
        first = await peek(remote)
      } catch (err) {
        remote?.stream.destroy()
        if (signal.aborted) return
        report(site.id,'connection',0)
        order.push(site.id+' (connection error)')
        // Ambiguous delivery may already have incurred a charge.
        if (!['ENOTFOUND','ECONNREFUSED','EHOSTUNREACH','ENETUNREACH'].includes(err.code)) break
        continue
      }
      const status = remote.status
      const invalid = status < 200 || status >= 300 || first.error ||
        (body.stream && !compact && !isSSE(remote.headers)) ||
        (first.leader && first.leader.head.length === 0) || (compact && !first.json)
      if (invalid) {
        remote.stream.destroy()
        report(site.id,'rejected',status)
        order.push(site.id+' ('+status+')')
        if (retryable(status,first.error)) continue
        break
      }
      report(site.id,'http',status)
      return forward(res,remote,false,first.bytes,first.leader)
    }
    // Never expose upstream error bodies, ChatGPT-like 401s, or quota headers
    // from another provider to the signed-in client.
    rejectRelay(res,'No successful response for the original model. '+order.join(', '))
  }

  const server = http.createServer({requestTimeout:120000,headersTimeout:15000}, (req,res) => {
    route(req,res).catch(err => {
      if (!res.destroyed) {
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
