import {isDeepStrictEqual} from 'node:util'
import {hasOutput,readBody,decode,parseJSON,clearEncoding,canReplay} from './protocol.mjs'

const encryptedReasoning=item=>item?.type==='reasoning' &&
  typeof item.encrypted_content==='string' && item.encrypted_content.length>0
const localReasoning=item=>encryptedReasoning(item) || (item?.type==='reasoning' &&
  /^rs_[\w-]+$/.test(item.id) && !!(item.summary?.length || item.content?.length))
// Missing remote resources and missing stateless reasoning IDs are different
// failures. Only the latter is recoverable from an inline item.
const missingId=error=>/^Item with id ['"](rs_[\w-]+)['"] not found\b/i.exec(error?.message)?.[1]

// This gateway refusal refers to a specific upstream account. Neither an
// automatic retry nor stripping reasoning can restore that account.
export function ownerUnavailable(status,data,headers,key) {
  if(status!==409 || hasOutput(data))return
  const message=data?.error?.message??data?.message??data?.detail??data
  if(typeof message!=='string' || !/^The proven encrypted agent owner is currently unavailable\.(?:\s|$)/.test(message))return
  const id=headers?.['x-request-id']
  const trace=typeof id==='string' && /^[\w.-]{1,128}$/.test(id) && !id.includes(key)?' Request ID: '+id:''
  return 'Upstream HTTP 409. The original account for this encrypted history is unavailable. '+
    'Keep this conversation and ask the provider to restore access. Retry after recovery or try a new branch.'+trace
}

// Never substitute a message for a compacted window. A rejection can also
// refer to an encrypted agent message, tool input or the compaction itself.
export function reasoningRefusal(event,status) {
  const error=event?.error
  if(!error || hasOutput(event) || (event.type && event.type!=='error') ||
     event.usage || event.response || error.usage)return false
  if(status===404)return !!missingId(error) && (!error.code || ['item_not_found','not_found','resource_not_found'].includes(error.code))
  return (status===400 || status===422) && error.code==='invalid_encrypted_content' &&
    (!error.type || error.type==='invalid_request_error') &&
    !/\b(?:cmp_|amsg_|compaction\b|agent_message\b)/i.test(error.message??'')
}

// Remember only IDs of successfully adapted reasoning, never the contents.
// Appended reasoning from the new backend must still travel intact. A fork,
// a key rotation, a different destination or a replaced window starts fresh.
export class History {
  boundaries=new Map()

  prepare(body,account,destination,thread=body?.client_metadata?.thread_id) {
    const input=body?.input
    if(!Array.isArray(input) || body.previous_response_id || body.conversation || body.prompt ||
       body.generate===false)return
    const last=input.findLastIndex(localReasoning)
    if(last<0)return
    const key=typeof thread==='string' && thread && JSON.stringify([account,destination,body.model,thread])
    const known=key && this.boundaries.get(key)
    const end=known?.through?input.findIndex(i=>localReasoning(i) && i.id===known.through):-1
    const adapt=(source,skip)=>{
      const items=[]
      for(const [index,item] of source.entries()) {
        if(!localReasoning(item) || !skip(item,index))items.push(item)
        else if(item.summary?.length || item.content?.length) {
          // An ID without its ciphertext can become a lookup on the wrong
          // backend. Keep the inline summary under its original role.
          const {encrypted_content,id,...readable}=item
          items.push(readable)
        }
      }
      return {...body,input:items}
    }
    const matches=(item,index)=>index<=end || known.ids?.has(item.id)
    let initial
    if(known && (end>=0 || input.some(i=>localReasoning(i) && known.ids?.has(i.id)))) {
      if(!canReplay(body))return
      initial=adapt(input,matches)
    }
    let boundary,previous,finished=false
    const valid=id=>typeof id==='string' && id.length>0 && id.length<=256
    return {
      initial,
      retry(error) {
        if(finished || (!initial && !canReplay(body)))return
        const submitted=previous?.input??initial?.input??input
        const missing=missingId(error)
        if(missing && body.store===true)return
        const compatible=missing?localReasoning:encryptedReasoning
        let item
        if(error.param && error.param!=='input') {
          const match=/^input\[(\d+)\](?:\.(?:id|encrypted_content))?$/.exec(error.param)
          item=match && submitted[Number(match[1])]
          if(!compatible(item) || (missing && item.id!==missing))return
        } else {
          const id=/\brs_[\w-]+/.exec(error.message??'')?.[0]
          if(id) {
            item=submitted.find(i=>compatible(i) && i.id===id)
            if(!item)return
          }
        }
        if(previous) {
          // Two distinct rejections in a stateless batch establish that
          // fixing one item at a time will strand a long, mixed history.
          if(!item || body.store!==false || !valid(item.id) || item.id===previous.id)return
        } else if(item) {
          // The index refers to the submitted array. Earlier refusals may
          // already have removed items and shifted every following index.
          if(valid(item.id)) {
            const ids=new Set(initial?known.ids:undefined)
            if(ids.size<32)ids.add(item.id)
            boundary={through:end>=0?known.through:undefined,ids}
          }
          const result=adapt(submitted,i=>i===item)
          previous={input:result.input,id:item.id}
          return result
        }
        if(!item && !submitted.some(encryptedReasoning))return
        finished=true
        boundary=valid(input[last].id)?{through:input[last].id}:undefined
        return adapt(submitted,()=>true)
      },
      remember:()=>{
        if(!key || !boundary || key.length>1024)return
        if(this.boundaries.size>=128 && !this.boundaries.has(key))this.boundaries.delete(this.boundaries.keys().next().value)
        this.boundaries.set(key,boundary)
      }
    }
  }
}

// Codex v2 signals compaction with a final protocol item on /responses.
// Convert only self-contained requests on endpoints explicitly opted in.
export function compactRequest(body) {
  const {model,input,instructions,prompt_cache_key}=body
  if(body.stream!==true || body.generate===false || body.previous_response_id || body.conversation || body.prompt ||
     !Array.isArray(input) || input.at(-1)?.type!=='compaction_trigger' ||
     input.some((i,n)=>n!==input.length-1 && i?.type==='compaction_trigger') || !canReplay(body))return
  // This endpoint rejects configuration_update. Codex supplies the active
  // settings and tools again on the next ordinary Responses turn.
  return {model,input:input.filter(i=>i?.type!=='compaction_trigger' && i?.type!=='configuration_update'),
    instructions,prompt_cache_key}
}

// A gateway can return a successful stream containing only an ordinary
// answer. Count the same terminal items as Codex, without buffering the reply.
export function checkCompaction(invalid) {
  let count=0,unknown=false
  return event=>{
    if(!event)unknown=true
    if(event?.type==='response.output_item.done' && isCompact(event.item))count++
    if(event?.type==='response.completed') {
      if(!unknown && count!==1)invalid()
      return false
    }
    return true
  }
}

export const isCompact=item=>item?.type==='compaction' || item?.type==='compaction_summary'

// Standalone endpoints return a JSON window. Codex rebuilds the user and
// developer prefix locally from the v2 trigger and consumes one opaque item.
export async function compactResponse(remote,input) {
  const limit=16*1024*1024
  const raw=await readBody(remote.stream,limit)
  const data=parseJSON(await decode(raw,remote.headers['content-encoding'],limit))
  const items=Array.isArray(data?.output) && data.output.filter(isCompact)
  const item=items?.[0]
  if(data?.error || (data?.status && data.status!=='completed') || items?.length!==1 ||
     (item.status && item.status!=='completed') || typeof item.encrypted_content!=='string' ||
     !item.encrypted_content.trim())return false
  // Only echoed user messages are already present in Codex's local prefix.
  // Never discard a new message or extra tool output from the returned window.
  let cursor=0
  for(const echo of data.output) {
    if(echo===item)continue
    if(echo?.role!=='user' || (echo.type && echo.type!=='message') || echo.content==null)return false
    while(cursor<input.length && !(input[cursor]?.role==='user' &&
      isDeepStrictEqual(input[cursor].content,echo.content)))cursor++
    if(cursor++>=input.length)return false
  }
  const response={id:data.id??item.id,model:data.model,created_at:data.created_at}
  const frame=(type,fields)=>'event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n'
  remote.bytes=Buffer.from(frame('response.created',{response})+
    frame('response.output_item.done',{output_index:0,item})+
    frame('response.completed',{response:{...response,status:'completed',output:[item],usage:data.usage}}))
  clearEncoding(remote.headers)
  delete remote.headers.etag
  remote.headers['content-type']='text/event-stream'
  return true
}
