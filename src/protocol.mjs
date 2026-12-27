import { gunzip, inflate, brotliDecompress, zstdDecompress,
  createGunzip, createInflate, createBrotliDecompress, createZstdDecompress } from 'node:zlib'
import { promisify } from 'node:util'

const codecs = new Map([
  ['gzip',{decode:promisify(gunzip),stream:createGunzip}],
  ['deflate',{decode:promisify(inflate),stream:createInflate}],
  ['br',{decode:promisify(brotliDecompress),stream:createBrotliDecompress}],
  ['zstd',{decode:promisify(zstdDecompress),stream:createZstdDecompress}]
])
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
  const codec=codecs.get(encoding)
  if (!codec) throw new Error('unknown_encoding')
  return codec.decode(bytes, {maxOutputLength:limit})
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

// Inspect only routing labels. Words in a user's prompt or tool definitions
// must never decide which provider receives the conversation.
const auxiliary=/(?:^|[._ -])(?:voice|audio|realtime|speech|transcriptions?|transcribe|tts|whisper|dictation|auto[._ -]?review|guardian|dots?|(?:thread|generate)?title(?:generation)?|titling|thread[._ -]?name)(?:[._ -]|$)/i
// Predictions use ordinary chat models. Only an explicit task label identifies them.
const auxiliaryLabel=value=>value==='composer_predictions' || auxiliary.test(value)
function auxiliaryTurn(t) {
  return auxiliaryLabel(t?.thread_source) || auxiliaryLabel(t?.request_kind) || t?.turn_trigger==='composer_predictions'
}

// Handshakes can predate the desktop labels. An unknown origin must fall
// back to HTTP for classification, never open a persistent official tunnel.
export function switchableTurn(headers,upgrade=false) {
  const origin=headers.originator || ''
  if(upgrade) {
    if(/^(?:codex_cli_rs|codex_vscode)$/i.test(origin))return
  } else if(!/^codex[._ -](?:work[._ -])?(?:desktop|app)$/i.test(origin) ||
           !headers['chatgpt-account-id'] || !/^Bearer \S+$/i.test(headers.authorization || ''))return
  const turn=parseJSON(headers['x-codex-turn-metadata'])
  if(auxiliaryLabel(headers['x-codex-subagent']) || auxiliaryTurn(turn))return
  return turn && typeof turn==='object' ? turn : {}
}

export function classify(body) {
  const meta=body?.client_metadata
  const turn=meta?.['x-codex-turn-metadata']
  if (auxiliary.test(body?.model) || auxiliaryLabel(meta?.originator) || auxiliaryLabel(meta?.source) ||
    auxiliaryTurn(meta) || auxiliaryTurn(typeof turn==='string'?parseJSON(turn):turn) || body?.audio ||
    body?.modalities && (!Array.isArray(body.modalities) || body.modalities.includes('audio'))) return 'auxiliary'
  return typeof body?.model==='string' && body.model.length<=160 && /^(?:gpt-[0-9]|o[0-9]|codex-)/i.test(body.model)
    ? 'inference':'unknown'
}

// Forward end-to-end headers by default, including new Codex extensions.
function endToEnd(source) {
  const headers={...source}
  for(const name of ['connection','transfer-encoding','upgrade','proxy-authorization','proxy-authenticate',
    'proxy-connection','keep-alive','te','trailer'])delete headers[name]
  if(source.connection)for(const name of source.connection.toLowerCase().split(','))delete headers[name.trim()]
  return headers
}

export function officialHeaders(source) {
  const headers=endToEnd(source)
  for(const k of ['host','expect','forwarded','x-forwarded-for'])delete headers[k]
  return headers
}

// Credential fields have meaning on the request and tool envelopes, not
// inside arbitrary user metadata, parameter schemas or examples. Actual
// login and provider secrets are still checked across the serialized input.
function checkEnvelope(value) {
  if(!value || typeof value!=='object')return
  if(value.type==='mcp' && (value.headers || value.authorization))throw new Error('nested_credentials')
  for(const key of Object.keys(value)) {
    if(/^(?:authorization|proxy-authorization|cookie|chatgpt-account-id|api[_-]?key|access_token|refresh_token|account_id)$/i.test(key)
        && typeof value[key]==='string' && value[key])throw new Error('nested_credentials')
  }
  if(Array.isArray(value.tools))value.tools.forEach(checkEnvelope)
}

// The built-in provider adds internal ChatGPT message data that the native
// Responses provider doesn't send. Keep client_metadata and the cache key intact.
export function relayBody(original) {
  const {account_id,identity,internal_chat_message_metadata_passthrough,...out}=original
  if(original.previous_response_id || original.conversation || original.prompt ||
      !(Array.isArray(out.input) || typeof out.input==='string'))
    throw new Error('incomplete_context')
  if(out.image && Object.hasOwn(out.image,'identity')){
    const {identity,...image}=out.image
    out.image=image
  }
  checkEnvelope(out)
  checkEnvelope(out.client_metadata)
  // Keep nested tool schemas and user metadata intact, even when a property
  // has the same name as a built-in message field.
  if(Array.isArray(out.input))out.input=out.input.map(item=>{
    if(item?.type==='item_reference')throw new Error('incomplete_context')
    checkEnvelope(item)
    if(!item || !Object.hasOwn(item,'internal_chat_message_metadata_passthrough'))return item
    const {internal_chat_message_metadata_passthrough,...rest}=item
    return rest
  })
  return JSON.stringify(out)
}

const providerOnly=new Set([
  'authorization','cookie','api-key','x-api-key','openai-organization','openai-project','version',
  'content-encoding','content-length'
])

function relayHeaders(source) {
  const headers=officialHeaders(source)
  // Codex sends uncompressed JSON to a native provider. The transport sets
  // its length and each attempt uses the selected provider's API key.
  for(const name of Object.keys(headers))
    if(providerOnly.has(name) || /^(?:x-)?chatgpt-/.test(name))delete headers[name]
  return headers
}

// Prepare once even if more than one endpoint is tried.
export function preparePayload(body,source,providers) {
  const json=relayBody(body)
  const headers=relayHeaders(source)
  const account=source['chatgpt-account-id']
  const secrets=[source.authorization.slice(7),account,...providers.map(p=>p.key)]
  const agent=headers['user-agent']
  if(!agent || /@|\bbearer\s|\b(?:authorization|cookie|api[-_ ]?key|token)\s*[:=]|\bsk-/i.test(agent) ||
     secrets.some(s=>s && agent.includes(s)))delete headers['user-agent']
  const fields=JSON.stringify(headers)
  for(const [i,s] of secrets.entries()) {
    if(!s || (i!==0 && s.length<12))continue
    const value=JSON.stringify(s).slice(1,-1)
    if(json.includes(value) || fields.includes(value))throw new Error('nested_credentials')
  }
  return {headers,body:Buffer.from(json)}
}

// Keep third-party rate limits and extensions. Only actual ChatGPT quota
// fields could overwrite the subscription meter in the desktop client.
const subscriptionHeaders=new Set([
  'x-codex-active-limit','x-codex-plan-type','x-codex-primary-over-secondary-limit-percent',
  'x-codex-credits-balance','x-codex-credits-has-credits','x-codex-credits-unlimited'
])
for(const window of ['primary','secondary'])
  for(const field of ['used-percent','reset-at','reset-after-seconds','window-minutes'])
    subscriptionHeaders.add(`x-codex-${window}-${field}`)

export function publicHeaders(source,official) {
  const headers=endToEnd(source)
  delete headers.location
  delete headers['set-cookie']
  if(!official)for(const name of subscriptionHeaders)delete headers[name]
  return headers
}

export function parseJSON(bytes) {
  if(!bytes)return null
  try { return JSON.parse(bytes) } catch { return null }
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

// Discard oversized frames from this observer only.
function frameReader(onEvent) {
  let frame='',skip=false,content=false,opening=true
  return bytes=>{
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
  }
}

// Observe one upstream chunk at a time. Forward the original bytes, including
// compression, even if the optional quota reader cannot decode the stream.
export async function* observeFrames(stream,onEvent,encoding) {
  const inspect=frameReader(onEvent)
  if(!encoding || encoding==='identity') {
    for await(const bytes of stream){inspect(bytes);yield bytes}
    return
  }
  const decoder=codecs.get(encoding)?.stream()
  if(!decoder){yield* stream;return}
  let pending
  decoder.on('data',inspect)
  decoder.on('error',()=>{onEvent(null);pending?.()})
  try {
    for await(const bytes of stream) {
      if(!decoder.destroyed)await new Promise(resolve=>{
        pending=resolve
        decoder.write(bytes,resolve)
      })
      yield bytes
    }
  } finally {decoder.destroy()}
}
