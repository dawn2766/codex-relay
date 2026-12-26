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

// Inspect only routing labels. Words in a user's prompt or tool definitions
// must never decide which provider receives the conversation.
const auxiliary=/(?:^|[._ -])(?:voice|audio|realtime|speech|transcriptions?|transcribe|tts|whisper|dictation|auto[._ -]?review|guardian|dots?|(?:thread|generate)?title(?:generation)?|titling|thread[._ -]?name)(?:[._ -]|$)/i
// Predictions use ordinary chat models. Only an explicit task label identifies them.
const auxiliaryLabel=value=>value==='composer_predictions' || auxiliary.test(value)
function auxiliaryTurn(value) {
  const t=typeof value==='string'?parseJSON(value):value
  return auxiliaryLabel(t?.thread_source) || auxiliaryLabel(t?.request_kind) || t?.turn_trigger==='composer_predictions'
}
export function auxiliaryRequest(headers) {
  return auxiliaryLabel(headers['x-codex-subagent']) || auxiliaryTurn(headers['x-codex-turn-metadata'])
}
export function classify(body) {
  const meta=body?.client_metadata
  if (auxiliary.test(body?.model) || auxiliaryLabel(meta?.originator) || auxiliaryLabel(meta?.source) ||
    auxiliaryTurn(meta) || auxiliaryTurn(meta?.['x-codex-turn-metadata']) || body?.audio ||
    body?.modalities && (!Array.isArray(body.modalities) || body.modalities.includes('audio'))) return 'auxiliary'
  return typeof body?.model==='string' && body.model.length<=160 && /^(?:gpt-[0-9]|o[0-9]|codex-)/i.test(body.model)
    ? 'inference':'unknown'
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
  return [body.prompt_cache_key,...groupingHeaders.map(name=>headers[name])]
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

// Carry inference options through, including new ones from a newer client.
// Remove account, telemetry and provider-owned references at the trust boundary.
export function relayBody(original,compact=false) {
  if (original.previous_response_id || original.conversation || original.prompt ||
      !(Array.isArray(original.input) || typeof original.input === 'string'))
    throw new Error('incomplete_context')
  const {client_metadata,metadata,internal_chat_message_metadata_passthrough,user,safety_identifier,
    account_id,session_id,thread_id,installation_id,conversation_id,identity,
    prompt_cache_key,previous_response_id,conversation,prompt,...out}=original
  if(out.image && typeof out.image==='object' && !Array.isArray(out.image)){
    const {identity,metadata,client_metadata,...image}=out.image
    out.image=image
  }
  if(!compact)out.store=false
  if (Array.isArray(out.input)) out.input = out.input.map(item => {
    if (item?.type === 'item_reference') throw new Error('incomplete_context')
    if (!item || typeof item !== 'object') return item
    const {internal_chat_message_metadata_passthrough,client_metadata,metadata,...copy} = item
    return copy
  })
  // Fail closed on hosted tools carrying their own credentials. Preserve the
  // order of messages, additional_tools, call IDs, results and compaction.
  return JSON.stringify(out, (k,v) => {
    if (/^(?:authorization|proxy-authorization|cookie|chatgpt-account-id|x-codex-turn-metadata|api[_-]?key|access_token|refresh_token|session_id|thread_id|account_id|installation_id)$/i.test(k)
        && typeof v==='string' && v)throw new Error('nested_credentials')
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

// Never reflect arbitrary metadata, keys or session identifiers in User-Agent.
export function desktopAgent(headers,body,providers) {
  const value=headers['user-agent']
  if(typeof value!=='string' || !/^[\x20-\x7e]{1,512}$/.test(value) ||
      /@|bearer|authorization|cookie|api[-_ ]?key|token|sk-|eyJ[\w-]{12}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i.test(value))return
  const ids=[headers.authorization?.slice(7),headers['chatgpt-account-id'],...groupingHints(body,headers),
    body.client_metadata?.thread_id,body.client_metadata?.session_id,...providers.map(p=>p.key)]
  if(!ids.some(id=>typeof id==='string' && id && value.includes(id)))return value
}

export function relayHeaders(key,agent,route,source={}) {
  const result={authorization:'Bearer '+key,'content-type':'application/json'}
  if(agent)result['user-agent']=agent
  if(desktopRequest(source))result.originator=source.originator
  for(const name of ['accept','accept-encoding'])
    if(source[name])result[name]=source[name]
  // A native Responses provider gets these response-format switches too.
  // Keep the switches separate from window, turn and installation metadata.
  for(const name of ['x-codex-exclude','x-codex-exclude-stream-fields','x-codex-beta-features']) {
    const value=source[name]
    if(value?.length<=512 && /^[a-z][a-z0-9_.]*(?:, *[a-z][a-z0-9_.]*)*$/.test(value))result[name]=value
  }
  const lite=source['x-openai-internal-codex-responses-lite']
  if(lite==='true' || lite==='false')result['x-openai-internal-codex-responses-lite']=lite
  if(route)for(const name of route.names)result[name]=route.key
  return result
}

const hop=new Set(['transfer-encoding','connection','keep-alive','location','set-cookie',
  'proxy-authenticate','proxy-authorization','upgrade','trailer','te'])
const publicFields=new Set(['content-type','content-encoding','content-length','retry-after',
  'retry-after-ms','x-request-id','request-id','date','cache-control','content-language'])
export function publicHeaders(headers,official) {
  const out={}
  for(const [k,v] of Object.entries(headers))
    if(official?!hop.has(k):publicFields.has(k))out[k]=v
  return out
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

// Read metadata without changing the bytes or waiting for a complete event to
// forward text. Discard oversized frames from this observer only.
export async function* observeFrames(stream,onEvent) {
  let frame='',skip=false,content=false,opening=true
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
        if(skip && opening)opening=onEvent(null)
        if(!skip && (opening || /codex\.rate_limits|response\.failed|"error"/.test(frame))) {
          const raw=frame.split(/\r?\n/).filter(s=>s.startsWith('data:')).map(s=>s.slice(5).trimStart()).join('\n')
          const event=parseJSON(Buffer.from(raw,'latin1'))
          if(raw)opening=onEvent(event)
        }
        frame=''
        skip=false
      }
    }
    yield bytes
  }
}
