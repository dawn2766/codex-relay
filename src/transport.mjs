import https from 'node:https'
import { createBrotliDecompress, createGunzip, createInflate, createZstdDecompress } from 'node:zlib'
import { pipeline } from 'node:stream'

const decompressors = {gzip:createGunzip,deflate:createInflate,br:createBrotliDecompress,zstd:createZstdDecompress}
const transient = new Set(['EAI_AGAIN','ECONNRESET','EPIPE','ETIMEDOUT','RELAY_CONNECT_TIMEOUT'])
const uploadBlock = 64 * 1024

// A reset alone says nothing about delivery. The transport can prove a
// partial upload only while the end of the JSON has never been queued.
export function deliveryError(err,received=false) {
  const code=err?.code
  const unsent=!received && (err?.unsent===true || (err?.unsent===undefined &&
    ['EAI_AGAIN','ENOTFOUND','ECONNREFUSED','EHOSTUNREACH','ENETUNREACH'].includes(code)))
  let reason='network'
  if(['EAI_AGAIN','ENOTFOUND'].includes(code))reason='dns'
  else if(code==='ECONNREFUSED')reason='refused'
  else if(['ECONNRESET','EPIPE','ERR_STREAM_PREMATURE_CLOSE'].includes(code))reason='reset'
  else if(/CERT|SELF_SIGNED|SSL|TLS|UNABLE_TO_VERIFY/.test(code??''))reason='tls'
  else if(['RELAY_CONNECT_TIMEOUT','ETIMEDOUT','RELAY_HEADER_TIMEOUT','RELAY_IDLE_TIMEOUT'].includes(code))reason='timeout'
  else if(/PROXY/.test(code??''))reason='proxy'
  else if(received)reason='response'
  if(!received && err?.partial===true)return {reason,unsent:false,partial:true}
  return {reason,unsent}
}

export function transport(proxy,{connectMs=15000,headerMs=240000,idleMs=300000,ca}={}) {
  const options={maxSockets:48,timeout:idleMs,...(ca?{ca}:{}),
    ...(proxy ? {proxyEnv:{HTTPS_PROXY:proxy}} : {})}
  const agent = new https.Agent({...options,keepAlive:true,maxFreeSockets:6})
  // Intermediaries may silently drop idle connections between lengthy turns.
  // Use a fresh socket for a billable POST; TLS session caching stays enabled.
  const paid = new https.Agent({...options,keepAlive:false})
  function once({url,method,headers,body,signal,independent,allowed,passthrough}) {
    return new Promise((resolve,reject) => {
      const upload=!Buffer.isBuffer(body)
      let started=false,partial=false,replyBytes=false,answered=false,timer
      const request = https.request(url, {
        method, agent:independent?paid:agent, signal, rejectUnauthorized:true,
        headers:{...headers,...(independent?{connection:'close'}:{}),
          ...(!upload && (body.length || method === 'POST') ? {'content-length':body.length} : {})}
      })
      function timeout(code) {
        request.destroy(Object.assign(new Error(code),{code}))
      }
      timer=setTimeout(()=>timeout('RELAY_CONNECT_TIMEOUT'),connectMs)
      request.on('error', err => {
        clearTimeout(timer)
        reject(Object.assign(new Error('transport_failed'),{
          code:err.code,unsent:!started,partial:partial && !replyBytes,
          // Only a fresh paid socket can provide this evidence. Even an
          // incomplete status line or a provisional response disqualifies it.
          resetBeforeReply:independent && started && !partial && !replyBytes && !answered &&
            (err.code==='ECONNRESET' || err.code==='EPIPE')
        }))
      })
      request.once('close',()=>clearTimeout(timer))
      request.once('socket',socket=>{
        function dispatch(){
          if(signal?.aborted || request.destroyed || started)return
          clearTimeout(timer)
          // The user may have disabled a site or exited during TLS setup.
          if(allowed && !allowed())return request.destroy(Object.assign(new Error('route_changed'),{code:'RELAY_ROUTE_CHANGED'}))
          started=true
          timer=setTimeout(()=>timeout('RELAY_HEADER_TIMEOUT'),headerMs)
          request.setTimeout(idleMs,()=>timeout('RELAY_IDLE_TIMEOUT'))
          if(independent) {
            // Keep the active TCP connection alive during long reasoning
            // pauses without reusing a previous turn's HTTP connection.
            request.setSocketKeepAlive(true,15000)
            socket.once('data',()=>{replyBytes=true})
          }
          if(upload) {
            // Do not use pipeline here. An early upstream error must not
            // destroy the downstream HTTP socket before it receives the reply.
            body.once('error',err=>request.destroy(err))
            body.pipe(request)
          } else if(independent && body.length>uploadBlock) {
            // Keep Content-Length and the exact payload. Wait for each write
            // before handing off the next block. Once the last block has
            // been handed off even a failed write is ambiguous.
            partial=true
            let offset=0
            function writeNext(err) {
              if(request.destroyed || signal?.aborted || answered)return
              if(err)return request.destroy(err)
              if(body.length-offset<=uploadBlock) {
                partial=false
                request.end(body.subarray(offset))
                return
              }
              const start=offset
              offset+=uploadBlock
              request.write(body.subarray(start,offset),writeNext)
            }
            writeNext()
          } else request.end(body)
        }
        if(request.reusedSocket || socket.authorized)dispatch()
        else socket.once('secureConnect',dispatch)
      })
      request.once('response', res => {
        answered=true
        clearTimeout(timer)
        const h = {...res.headers}
        let stream = res
        const enc = h['content-encoding']
        if (!passthrough && Object.hasOwn(decompressors,enc)) {
          stream = decompressors[enc]()
          pipeline(res,stream,()=>{})
          delete h['content-encoding']
          delete h['content-length']
        }
        resolve({status:res.statusCode,headers:h,stream})
      })
    })
  }
  async function open(req) {
    try {return await once(req)}
    catch(err) {
      if(!req.independent || !(err.unsent || err.partial) || !transient.has(err.code) || req.signal?.aborted)throw err
      return once(req)
    }
  }
  open.close = () => {agent.destroy(); paid.destroy()}
  return open
}
