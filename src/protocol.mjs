import { gunzip, inflate, brotliDecompress, zstdDecompress } from 'node:zlib'
import { promisify } from 'node:util'
import { createHmac } from 'node:crypto'

const decoders = {gzip:gunzip,deflate:inflate,br:brotliDecompress,zstd:zstdDecompress}
const MAX_BODY = 128 * 1024 * 1024

export async function readBody(stream, max = MAX_BODY) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > max) throw new Error('body_too_large')
    chunks.push(chunk)
  }
  return chunks.length===1?chunks[0]:Buffer.concat(chunks,size)
}
export async function decode(bytes, encoding, limit = MAX_BODY) {
  if (!encoding || encoding === 'identity') return bytes
  if (!Object.hasOwn(decoders,encoding)) throw new Error('unknown_encoding')
  return promisify(decoders[encoding])(bytes, {maxOutputLength:limit})
}

export function parseProviders(entries) {
  const seen = new Set(['auto','official','openai','local','chatgpt'])
  return entries.map(({id,baseUrl,key}) => {
    const u = new URL(baseUrl)
    if (typeof id!=='string' || !/^[a-z0-9_-]{1,32}$/i.test(id) || seen.has(id.toLowerCase()) ||
        u.protocol !== 'https:' || u.username || u.password || u.search || u.hash ||
        !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) ||
        !/^[a-z0-9/_.~-]*$/i.test(u.pathname) || /\/responses\/*$/i.test(u.pathname) || baseUrl.includes('..') ||
        (key && !/^[\x21-\x7e]{1,4096}$/.test(key))) throw new Error('invalid_provider')
    seen.add(id.toLowerCase())
    return {id, baseUrl:u.href.replace(/\/+$/, ''), key:key||''}
  })
}

// CLI, IDE and auxiliary requests never need a copy of the transcript.
export function desktopRequest(headers) {
  return !!headers['chatgpt-account-id'] && /^Bearer \S+$/i.test(headers.authorization || '') &&
    /^codex[._ -](?:work[._ -])?(?:desktop|app)$/i.test(headers.originator || '')
}

export function isInference(headers,body) {
  if (typeof body?.model!=='string' || body.model.length>160 || !/^(?:gpt-[0-9]|o[0-9]|codex-)/i.test(body.model)) return false
  const origin = [headers.originator,body?.client_metadata?.originator,headers['x-codex-subagent'],
    body?.model,body?.client_metadata?.source].join(' ')
  if (/voice|audio|realtime|speech|transcri|tts|whisper|dictat|auto-review|guardian|(?:^|[._ -])dots?(?:[._ -]|$)/i.test(origin)
    || body.audio || body.modalities && (!Array.isArray(body.modalities) || body.modalities.includes('audio'))) return false
  return true
}

export function officialHeaders(source) {
  const headers = {...source}
  for (const k of ['host','connection','transfer-encoding','upgrade','proxy-authorization',
    'proxy-connection','keep-alive','te','trailer','expect','forwarded','x-forwarded-for']) delete headers[k]
  return headers
}

// Codex normally uses the thread ID as its cache key. Keep the grouping but
// never forward that ID. The random installation namespace survives sleep
// and upgrades. Neither prompts nor credentials are part of the derivation.
const groupingHeaders=['thread-id','thread_id','session-id','session_id']
function groupingHints(body,headers) {
  return [body.prompt_cache_key,...groupingHeaders.map(name=>headers[name]),
    body.client_metadata?.thread_id,body.client_metadata?.session_id]
}
export function cacheRoute(namespace,site,body,headers) {
  const hint=groupingHints(body,headers)
    .find(s=>typeof s==='string' && s.length<=512 && s.trim())
  if(!hint)return
  const key=createHmac('sha256',namespace)
    .update(JSON.stringify(['relay-cache-v1',site.id,site.baseUrl,headers['chatgpt-account-id'],body.model,hint]))
    .digest('hex')
  // Native Codex can repeat its cache key in routing headers. Preserve the
  // equality, never the original ID or a conflicting / per-request value.
  return {key,names:groupingHeaders.filter(name=>headers[name]===hint)}
}

const fields = ['model','instructions','input','tools','tool_choice','parallel_tool_calls','reasoning',
  'text','include','stream','max_output_tokens','max_tool_calls','temperature','top_p','top_logprobs',
  'truncation','context_management']
export function relayBody(original, compact) {
  // An incremental request cannot be replayed safely on another endpoint.
  if (original.previous_response_id || original.conversation || original.prompt ||
      !(Array.isArray(original.input) || typeof original.input === 'string'))
    throw new Error('incomplete_context')
  const out = {}
  for (const k of fields) if (Object.hasOwn(original,k)) out[k] = original[k]
  // Preserve explicit rendering choices that affect prefix matching. Never
  // opt in to an extended lifetime or add a breakpoint on the user's behalf.
  const compression=original.image?.context_compression
  if (['auto','enabled','disabled'].includes(compression)) out.image={context_compression:compression}
  const mode=original.prompt_cache_options?.mode
  if (!compact && ['implicit','explicit'].includes(mode)) out.prompt_cache_options={mode}
  if (!compact) out.store = false
  if (Array.isArray(out.input)) out.input = out.input.map(item => {
    if (item?.type === 'item_reference') throw new Error('incomplete_context')
    if (!item || typeof item !== 'object') return item
    const {internal_chat_message_metadata_passthrough,client_metadata,metadata,...copy} = item
    return copy
  })
  // Fail closed on hosted tools carrying their own credentials. Preserve the
  // order of messages, additional_tools, call IDs, results and compaction.
  return JSON.stringify(out, (k,v) => {
    if (/^(authorization|proxy-authorization|cookie|chatgpt-account-id|x-codex-turn-metadata)$/i.test(k)
        && typeof v === 'string') throw new Error('nested_credentials')
    if (v?.type === 'mcp' && (v.headers || v.authorization)) throw new Error('nested_credentials')
    return v
  })
}

// Serialize and check the transcript only once, even with several refusals.
// The per-site key is the only field that can change between submissions.
export function preparePayload(body,compact,headers,providers) {
  const json=relayBody(body,compact)
  const account=headers['chatgpt-account-id']
  const secrets=[headers.authorization.slice(7),account,...providers.map(p=>p.key)]
  if(secrets.some((s,i)=>s && (i===0 || s.length>=12) && json.includes(JSON.stringify(s).slice(1,-1))))
    throw new Error('nested_credentials')
  return cache=>Buffer.from(!cache || compact ? json :
    json.slice(0,-1)+',"prompt_cache_key":'+JSON.stringify(cache)+'}')
}

// Carry over only the original desktop User-Agent. Other headers are built
// from scratch. Never reflect arbitrary metadata, keys or session identifiers.
export function desktopAgent(headers,body,providers) {
  const value=headers['user-agent']
  if(typeof value!=='string' || !/^[\x20-\x7e]{1,512}$/.test(value) ||
      /@|bearer|authorization|cookie|api[-_ ]?key|token|sk-|eyJ[\w-]{12}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i.test(value))return
  const ids=[headers.authorization?.slice(7),headers['chatgpt-account-id'],...groupingHints(body,headers),...providers.map(p=>p.key)]
  if(!ids.some(id=>typeof id==='string' && id && value.includes(id)))return value
}

export function relayHeaders(key,agent,route) {
  const result={authorization:'Bearer '+key,'content-type':'application/json',
    accept:'text/event-stream, application/json','accept-encoding':'identity',...(agent?{'user-agent':agent}:{})}
  if(route)for(const name of route.names)result[name]=route.key
  return result
}

export function publicHeaders(headers, official) {
  const out = {}
  for (const [k,v] of Object.entries(headers)) {
    if (['content-type','content-encoding'].includes(k) ||
        (official && !['transfer-encoding','connection','keep-alive','location',
          'set-cookie','proxy-authenticate','upgrade','trailer'].includes(k))) out[k] = v
  }
  return {...out,'cache-control':'no-store','x-content-type-options':'nosniff'}
}

export function parseJSON(bytes) {
  try { return JSON.parse(bytes.toString('utf8')) } catch { return null }
}

// JSON and SSE gateways can report output or usage on either envelope.
// Some omit the total and return only input/output or prompt/completion counts.
function hasResult(value) {
  const usage=value?.usage
  return !!(value?.output?.length || value?.output_text || value?.item || value?.delta || value?.tool_calls?.length) ||
    usage?.total_tokens>0 || usage?.input_tokens>0 ||
    usage?.output_tokens>0 || usage?.prompt_tokens>0 || usage?.completion_tokens>0 ||
    usage?.input_tokens_details?.cached_tokens>0 || usage?.input_tokens_details?.cache_write_tokens>0
}
export function hasOutput(value) {
  return hasResult(value) || hasResult(value?.response)
}

// Keep response.created / keepalives private until the first real output, so
// an immediate SSE quota error can still be replaced with a single new stream.
export async function inspectStream(stream) {
  const it = stream[Symbol.asyncIterator]()
  const head = []
  let pending = '', total = 0, opening = true
  const result = (error=null) => ({head,it,error})
  for (;;) {
    let chunk
    try { chunk=await it.next() }
    catch (err) {
      // A partial event might contain generated text or a tool call. Only a
      // reset at an intact opening frame boundary qualifies for recovery.
      if (opening && !pending.trim() && ['ECONNRESET','ERR_STREAM_PREMATURE_CLOSE'].includes(err.code))
        err.resetBeforeOutput=true
      throw err
    }
    if (chunk.done) return {...result(),incomplete:true}
    const {value}=chunk
    head.push(value)
    total += value.length
    // latin1 gives one character per byte even across split UTF-8 sequences.
    pending += value.toString('latin1')
    let match
    while ((match = /\r?\n\r?\n/.exec(pending))) {
      const frame = pending.slice(0,match.index)
      pending = pending.slice(match.index + match[0].length)
      const lines=frame.split(/\r?\n/)
      const data = lines.filter(x => x.startsWith('data:'))
        .map(x => x.slice(5).trimStart()).join('\n')
      if (!data) {
        if (lines.some(line=>line.trim() && !line.startsWith(':') && !/^event:\s*ping\s*$/.test(line))) opening=false
        continue
      }
      const event = parseJSON(Buffer.from(data,'latin1'))
      if (!event) return {...result(),incomplete:true}
      if (hasOutput(event)) return result()
      if (['response.failed','error'].includes(event?.type) || event?.error) return result(event)
      if (!['response.created','response.in_progress','ping'].includes(event.type)) {
        if (!['response.queued','codex.rate_limits','response.metadata','response.model_info'].includes(event.type))
          return result()
        opening=false
      }
      if (event.response?.error || lines.some(line=>line.startsWith('event:') && line.slice(6).trim()!==event.type))
        opening=false
    }
    if (total >= 256*1024) return result()
  }
}

// Read metadata without changing the bytes or waiting for a complete event to
// forward text. Discard oversized frames from this observer only.
export async function* observeFrames(stream,onEvent) {
  let frame='',skip=false,content=false
  for await(const bytes of stream) {
    const data=bytes.toString('latin1')
    let start=0
    while(start<data.length) {
      const end=data.indexOf('\n',start)
      const piece=end<0?data.slice(start):data.slice(start,end+1)
      start+=piece.length
      if(!skip && frame.length+piece.length>128*1024){frame='';skip=true}
      if(!skip)frame+=piece
      if(!content && /[^\r\n]/.test(piece))content=true
      if(end<0)break
      const blank=!content
      content=false
      if(blank) {
        if(!skip && /codex\.rate_limits|response\.failed|"error"/.test(frame)) {
          const raw=frame.split(/\r?\n/).filter(s=>s.startsWith('data:')).map(s=>s.slice(5).trimStart()).join('\n')
          const event=parseJSON(Buffer.from(raw,'latin1'))
          if(event)onEvent(event)
        }
        frame=''
        skip=false
      }
    }
    yield bytes
  }
}
