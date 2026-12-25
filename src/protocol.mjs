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
  const seen = new Set(['auto', 'official'])
  return entries.map(({id,baseUrl,key}) => {
    const u = new URL(baseUrl)
    if (!/^[a-z0-9_-]{1,32}$/i.test(id) || seen.has(id) ||
        u.protocol !== 'https:' || u.username || u.password || u.search || u.hash ||
        !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) ||
        !/^[a-z0-9/_.~-]*$/i.test(u.pathname) ||
        (key && !/^[\x21-\x7e]+$/.test(key))) throw new Error('invalid_provider')
    seen.add(id)
    return {id, baseUrl:u.href.replace(/\/+$/, ''), key:key||''}
  })
}

export function isInference(path, method, headers, body) {
  // Auxiliary services and unknown new endpoints stay on the official route.
  if (method !== 'POST' || !['/responses','/responses/compact'].includes(path)
    || !headers['chatgpt-account-id'] || !/^Bearer \S+$/i.test(headers.authorization || '')) return false
  // Other programs (notably standalone CLI and IDE clients) may read the
  // same config.toml. A shared base URL does not authorize them to spend.
  if (!/^codex[._ -](?:work[._ -])?(?:desktop|app)$/i.test(headers.originator || '')) return false
  const origin = [headers.originator,body?.client_metadata?.originator,headers['x-codex-subagent'],
    body?.model,body?.client_metadata?.source].join(' ')
  if (/voice|audio|realtime|speech|transcri|tts|whisper|dictat|auto-review|guardian|(?:^|[._ -])dots?(?:[._ -]|$)/i.test(origin)
    || body?.audio || body?.modalities?.includes?.('audio')) return false
  return typeof body?.model==='string' && body.model.length<=160 && /^(?:gpt-[0-9]|o[0-9]|codex-)/i.test(body.model)
}

export function officialHeaders(source) {
  const headers = {...source,'accept-encoding':'identity'}
  for (const k of ['host','connection','transfer-encoding','content-length','upgrade','proxy-authorization',
    'proxy-connection','keep-alive','te','trailer','expect','forwarded','x-forwarded-for']) delete headers[k]
  return headers
}

// Codex normally uses the thread ID as its cache key. Keep the grouping but
// never forward that ID. The random installation namespace survives sleep
// and upgrades. Neither prompts nor credentials are part of the derivation.
export function cacheKey(namespace,site,body,headers) {
  const hint=[body.prompt_cache_key,headers['thread-id'],headers['session-id']]
    .find(s=>typeof s==='string' && s.length<=512 && s.trim())
  if(!hint)return
  return createHmac('sha256',namespace)
    .update(JSON.stringify(['relay-cache-v1',site.id,site.baseUrl,headers['chatgpt-account-id'],body.model,hint]))
    .digest('hex')
}

const fields = ['model','instructions','input','tools','tool_choice','parallel_tool_calls','reasoning',
  'text','include','stream','max_output_tokens','temperature','top_p','truncation','context_management']
export function relayBody(original, compact, cache) {
  // An incremental request cannot be replayed safely on another endpoint.
  if (original.previous_response_id || original.conversation || original.prompt ||
      !(Array.isArray(original.input) || typeof original.input === 'string'))
    throw new Error('incomplete_context')
  const out = {}
  for (const k of fields) if (Object.hasOwn(original,k)) out[k] = original[k]
  if (!compact) {
    out.store = false
    out.instructions ??= 'You are Codex, a coding assistant.'
    if(cache)out.prompt_cache_key=cache
  }
  if (Array.isArray(out.input)) out.input = out.input.map(item => {
    if (item?.type === 'item_reference') throw new Error('incomplete_context')
    if (!item || typeof item !== 'object') return item
    const {internal_chat_message_metadata_passthrough,client_metadata,metadata,...copy} = item
    return copy
  })
  // Fail closed on hosted tools carrying their own credentials. Preserve the
  // order of messages, additional_tools, call IDs, results and compaction.
  return Buffer.from(JSON.stringify(out, (k,v) => {
    if (/^(authorization|proxy-authorization|cookie|chatgpt-account-id|x-codex-turn-metadata)$/i.test(k)
        && typeof v === 'string') throw new Error('nested_credentials')
    if (v?.type === 'mcp' && (v.headers || v.authorization)) throw new Error('nested_credentials')
    return v
  }))
}

// Carry over only the original desktop User-Agent. Other headers are built
// from scratch. Never reflect arbitrary metadata, keys or session identifiers.
export function desktopAgent(headers,body,providers) {
  const value=headers['user-agent']
  if(typeof value!=='string' || !/^[\x20-\x7e]{1,512}$/.test(value) ||
      /@|bearer|authorization|cookie|api[-_ ]?key|token|sk-|eyJ[\w-]{12}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i.test(value))return
  const ids=[headers.authorization?.slice(7),headers['chatgpt-account-id'],headers['thread-id'],headers['session-id'],
    body.prompt_cache_key,...providers.map(p=>p.key)]
  if(!ids.some(id=>typeof id==='string' && id && value.includes(id)))return value
}

export function relayHeaders(key,agent) {
  return {authorization:'Bearer '+key,'content-type':'application/json',
    accept:'text/event-stream, application/json','accept-encoding':'identity',...(agent?{'user-agent':agent}:{})}
}

export function publicHeaders(headers, official) {
  const out = {}
  for (const [k,v] of Object.entries(headers)) {
    if (['content-type','content-encoding'].includes(k) ||
        (official && !['transfer-encoding','content-length','connection','keep-alive','location',
          'set-cookie','proxy-authenticate','upgrade','trailer'].includes(k))) out[k] = v
  }
  return {...out,'cache-control':'no-store','x-content-type-options':'nosniff'}
}

export function parseJSON(bytes) {
  try { return JSON.parse(bytes.toString('utf8')) } catch { return null }
}

// Keep response.created / keepalives private until the first real output, so
// an immediate SSE quota error can still be replaced with a single new stream.
export async function inspectStream(stream) {
  const it = stream[Symbol.asyncIterator]()
  const head = []
  let pending = '', total = 0
  const result = (error=null) => ({head,it,error})
  for (;;) {
    const {done,value} = await it.next()
    if (done) return {...result(),incomplete:true}
    head.push(value)
    total += value.length
    // latin1 gives one character per byte even across split UTF-8 sequences.
    pending += value.toString('latin1')
    let match
    while ((match = /\r?\n\r?\n/.exec(pending))) {
      const frame = pending.slice(0,match.index)
      pending = pending.slice(match.index + match[0].length)
      const data = frame.split(/\r?\n/).filter(x => x.startsWith('data:'))
        .map(x => x.slice(5).trimStart()).join('\n')
      if (!data) continue
      const event = parseJSON(Buffer.from(data,'latin1'))
      if (['response.failed','error'].includes(event?.type) || event?.error) return result(event)
      if (!['response.created','response.in_progress','response.queued','ping','codex.rate_limits',
        'response.metadata','response.model_info'].includes(event?.type)) return result()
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
