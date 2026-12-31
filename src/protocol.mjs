import { gunzip, inflate, brotliDecompress, zstdDecompress,
  createGunzip, createInflate, createBrotliDecompress, createZstdDecompress } from 'node:zlib'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'

const codecs = new Map([
  ['gzip',{decode:promisify(gunzip),stream:createGunzip}],
  ['deflate',{decode:promisify(inflate),stream:createInflate}],
  ['br',{decode:promisify(brotliDecompress),stream:createBrotliDecompress}],
  ['zstd',{decode:promisify(zstdDecompress),stream:createZstdDecompress}]
])
export const MAX_BODY = 128 * 1024 * 1024
export const OFFICIAL='https://chatgpt.com/backend-api/codex'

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

// Only the one-response WebSocket adapter needs decoded SSE. Normal HTTP
// forwards the original wire bytes, including content encoding.
export async function* responseEvents(stream,encoding) {
  if(encoding && encoding!=='identity') {
    const decoder=codecs.get(encoding)?.stream()
    if(!decoder)throw new Error('unknown_encoding')
    // An early terminal frame also closes the upstream iterator.
    const done=pipeline(stream,decoder).catch(err=>decoder.destroy(err))
    try {yield* responseEvents(decoder)}
    finally {decoder.destroy();await done}
    return
  }
  let parts=[],size=0,lines=[]
  for await(const chunk of stream) {
    for(let start=0;start<chunk.length;) {
      const end=chunk.indexOf(10,start)
      const part=chunk.subarray(start,end<0?chunk.length:end)
      size+=part.length+(end<0?0:1)
      if(size>MAX_BODY)throw new Error('event_too_large')
      parts.push(part)
      if(end<0)break
      start=end+1
      const line=(parts.length===1?part:Buffer.concat(parts)).toString().replace(/\r$/,'')
      parts=[]
      if(!line) {
        if(lines.length)yield lines.join('\n')
        size=0
        lines=[]
      } else if(line.startsWith('data:'))lines.push(line.slice(line[5]===' '?6:5))
    }
  }
}

export const isAlias=id=>typeof id==='string' && /^relay-[a-f0-9]{24}$/.test(id)
export const validModel=id=>typeof id==='string' && id.length<=160 && !isAlias(id) &&
  /^[\p{L}\p{N}_~\[][\p{L}\p{N}._:/@+~\[\]-]*$/u.test(id)

export function modelIds(models=[]) {
  if(!Array.isArray(models) || !models.every(validModel))throw new Error('invalid_models')
  return [...new Set(models)]
}

export function parseProviders(entries) {
  const seen = new Set(['auto','official','openai','local','chatgpt'])
  return entries.map(({id,baseUrl,key,models,webSocket,excludeFromAuto,compactEndpoint,compactTarget}) => {
    const u = new URL(baseUrl)
    if (typeof id!=='string' || !/^[a-z0-9_-]{1,32}$/i.test(id) || seen.has(id.toLowerCase()) ||
        u.protocol !== 'https:' || u.username || u.password || u.search || u.hash ||
        !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) ||
        !/^[a-z0-9/_.~-]*$/i.test(u.pathname) || /\/responses\/*$/i.test(u.pathname) || baseUrl.includes('..') ||
        (key && !/^[\x21-\x7e]{1,4096}$/.test(key))) throw new Error('invalid_provider')
    seen.add(id.toLowerCase())
    return {id,baseUrl:u.href.replace(/\/+$/, ''),key:key||'',models:modelIds(models),
      webSocket:webSocket===true,excludeFromAuto:excludeFromAuto===true,compactEndpoint:compactEndpoint===true,
      ...((compactTarget==='compact' || compactTarget==='auto') && compactEndpoint!==true?{compactTarget}:{})}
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

export const chatAuth=headers=>!!headers['chatgpt-account-id'] && /^Bearer \S+$/i.test(headers.authorization || '')

function routingAlias(headers,alias) {
  const hint=headers['x-codex-routing-hint']
  return alias?hint==='model='+alias:hint?.startsWith('model=') && isAlias(hint.slice(6))
}

// A client that shares the picker cache may not be allowed to use its aliases.
export function aliasHint(headers,meta) {
  return routingAlias(headers) || isAlias((meta??parseJSON(headers['x-codex-turn-metadata']))?.model)
}

// Auxiliary requests can carry a different alias in each routing label.
// Leave their compressed body and all unrelated metadata intact.
export function rewriteAliasHints(headers,model,alias) {
  replaceModel(headers,alias,model)
  if(!routingAlias(headers,alias))return
  if(/^[\x21-\x7e]+$/.test(model))headers['x-codex-routing-hint']='model='+model
  else delete headers['x-codex-routing-hint']
}

// Handshakes can predate client labels. An unknown origin must fall
// back to HTTP for classification, never open a persistent official tunnel.
export function switchableTurn(headers,upgrade=false,codexIm=false) {
  const origin=headers.originator || ''
  if(upgrade) {
    if(/^(?:codex_cli_rs|codex_vscode)$/i.test(origin))return
  } else {
    if(!/^codex[._ -](?:work[._ -])?(?:desktop|app)$/i.test(origin) &&
       !(codexIm===true && origin==='codex-im'))return
    if(!chatAuth(headers))return
  }
  const turn=parseJSON(headers['x-codex-turn-metadata'])
  if(auxiliaryLabel(headers['x-codex-subagent']) || auxiliaryTurn(turn))return
  return turn && typeof turn==='object' ? turn : {}
}

export function turnMetadata(body) {
  const turn=body?.client_metadata?.['x-codex-turn-metadata']
  return typeof turn==='string'?parseJSON(turn):turn
}

export function classify(body,turn=turnMetadata(body)) {
  const meta=body?.client_metadata
  if (auxiliary.test(body?.model) || auxiliaryLabel(meta?.originator) || auxiliaryLabel(meta?.source) ||
    auxiliaryTurn(meta) || auxiliaryTurn(turn) || body?.audio ||
    body?.modalities && (!Array.isArray(body.modalities) || body.modalities.includes('audio'))) return 'auxiliary'
  return isAlias(body?.model) || typeof body?.model==='string' && body.model.length<=160 && /^(?:gpt-[0-9]|o[0-9]|codex-)/i.test(body.model)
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

export function officialHeaders(source,alias,model,rewritten=false) {
  const headers=endToEnd(source)
  for(const k of ['host','expect','forwarded','x-forwarded-for'])delete headers[k]
  if(alias || rewritten)clearEncoding(headers)
  if(alias)rewriteAliasHints(headers,model,alias)
  return headers
}

export function clearEncoding(headers) {
  for(const key of ['content-encoding','content-length','content-md5','digest','content-digest'])delete headers[key]
}

const messageMetadata='internal_chat_message_metadata_passthrough'
const usesUpload=parts=>Array.isArray(parts) && parts.some(part=>
  part?.file_id && (part.type==='input_file' || part.type==='input_image' || part.type==='input_audio'))

// Check hosted resources only on the built-in tools that resolve those IDs.
function usesRemoteTools(tools) {
  return Array.isArray(tools) && tools.some(tool=>{
    switch(tool?.type) {
      case 'file_search':return tool.vector_store_ids?.length
      case 'image_generation':return tool.input_image_mask?.file_id
      case 'code_interpreter':return typeof tool.container==='string'?tool.container:tool.container?.file_ids?.length
      case 'shell': {
        const env=tool.environment
        return env?.container_id || env?.file_ids?.length || (env?.type==='container_auto' &&
          Array.isArray(env.skills) && env.skills.some(skill=>skill?.type==='skill_reference' && skill.skill_id))
      }
    }
  })
}

// Check references before a route change or a compatibility retry. Inspect
// protocol fields, never text, schemas or JSON examples.
export function canReplay(body,portablePreviousId) {
  if((body.previous_response_id && body.previous_response_id!==portablePreviousId) || body.conversation || body.prompt)return false
  if(usesRemoteTools(body.tools))return false
  const {input}=body
  if(typeof input==='string')return true
  if(!Array.isArray(input))return false
  for(const item of input) {
    const type=item?.type
    // ItemReference may omit its type and contain only an ID.
    if(type==='item_reference')return false
    if(!type && item?.id && Object.keys(item).every(k=>k==='id' || k===messageMetadata))return false
    if(type==='computer_call_output' && item.output?.file_id)return false
    if(type==='code_interpreter_call' && item.container_id)return false
    if(type==='shell_call' && item.environment?.container_id)return false
    if((type==='additional_tools' || type==='tool_search_output') && usesRemoteTools(item.tools))return false
    if(type==='configuration_update' && usesRemoteTools(item.tools?.replace??item.tools?.add))return false
    if(usesUpload(item?.content) || usesUpload(item?.output))return false
  }
  return true
}

// Some gateways copy a call handle into the item's ID. Fix only that
// recognizable shape. Call handles also join the tool result and never change.
const itemPrefixes=new Map([['custom_tool_call','ctc_'],['function_call','fc_']])
function repairCallIds(input) {
  let ids,changed=false
  if(Array.isArray(input))for(const item of input) {
    const prefix=itemPrefixes.get(item?.type)
    if(!prefix || typeof item.id!=='string' || item.id!==item.call_id || !/^call_[\w-]+$/.test(item.id))continue
    // Build an index only for affected histories. A reference may depend
    // on the original ID, and a different item may already own our candidate.
    if(!ids) {
      if(input.some(i=>i?.type==='item_reference' || (!i?.type && i?.id)))return false
      ids=new Set(input.map(i=>i?.id))
    }
    const id=prefix+item.id.slice(5)
    if(ids.has(id))delete item.id
    else {item.id=id;ids.add(id)}
    changed=true
  }
  return changed
}

// A subscription alias keeps all native account and message fields.
export function relayBody(body,decoded,model=body.model,official=false) {
  // Remove only built-in provider fields at their protocol-defined locations.
  // Tool definitions, outputs and model-visible text are opaque to Relay.
  let changed=repairCallIds(body.input)
  if(model!==body.model) {
    changed=true
    replaceModel(body.client_metadata,body.model,model)
    body.model=model
  }
  if(official)return changed?Buffer.from(JSON.stringify(body)):decoded
  function omit(object,key) {
    if(object && Object.hasOwn(object,key)) {
      delete object[key]
      changed=true
    }
  }
  omit(body,'account_id')
  omit(body,'identity')
  omit(body.image,'identity')
  omit(body,messageMetadata)
  if(Array.isArray(body.input))for(const item of body.input)omit(item,messageMetadata)
  return changed?Buffer.from(JSON.stringify(body)):decoded
}

const providerOnly=new Set([
  'authorization','cookie','api-key','x-api-key','openai-organization','openai-project','version',
  'content-encoding','content-length','content-md5','digest','content-digest'
])

export const metadataHeader=meta=>JSON.stringify(meta).replace(/[^\x20-\x7e]/g,
  c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))

// Codex also puts the selected slug in routing metadata. Only replace
// that field, never text, tool arguments or other model references.
function replaceModel(fields,alias,model) {
  const name='x-codex-turn-metadata'
  const value=fields?.[name]
  const meta=typeof value==='string'?parseJSON(value):value
  if(alias?meta?.model!==alias:!isAlias(meta?.model))return
  meta.model=model
  if(typeof value==='string')fields[name]=metadataHeader(meta)
}

export function relayHeaders(source,providers,alias,model) {
  const headers=officialHeaders(source,alias,model)
  // Keep authentication on its own connection, including copies in extension
  // headers. The transport sets the decoded length and the site's own key.
  const credentials=[source.authorization.slice(7),...providers.map(p=>p.key).filter(k=>k?.length>=12)]
  for(const name of Object.keys(headers))
    if(providerOnly.has(name) || /^(?:x-)?chatgpt-/.test(name) ||
       credentials.some(key=>headers[name].includes(key)))delete headers[name]
  return headers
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

// A gateway may report cache reads or writes even when it omits token totals.
const cacheUsed=details=>details?.cached_tokens>0 || details?.cache_write_tokens>0
function hasResult(value) {
  const usage=value?.usage
  return !!(value?.output?.length || value?.output_text || value?.item || value?.delta || value?.tool_calls?.length) ||
    usage?.total_tokens>0 || usage?.input_tokens>0 ||
    usage?.output_tokens>0 || usage?.prompt_tokens>0 || usage?.completion_tokens>0 ||
    usage?.cached_input_tokens>0 || usage?.cache_write_input_tokens>0 ||
    usage?.cache_read_input_tokens>0 || usage?.cache_creation_input_tokens>0 ||
    cacheUsed(usage?.input_tokens_details) || cacheUsed(usage?.prompt_tokens_details)
}
export function hasOutput(value) {
  return hasResult(value) || hasResult(value?.response) || hasResult(value?.error) || hasResult(value?.response?.error)
}

// An unrecognized event can represent model output, a tool or a charge.
export function openingEvent(event) {
  return ['response.created','response.in_progress','response.queued','response.metadata',
    'response.model_info','codex.rate_limits','ping'].includes(event?.type) && !hasOutput(event)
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
