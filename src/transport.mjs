import https from 'node:https'
import { createBrotliDecompress, createGunzip, createInflate, createZstdDecompress } from 'node:zlib'
import { pipeline } from 'node:stream'

const decompressors = {gzip:createGunzip,deflate:createInflate,br:createBrotliDecompress,zstd:createZstdDecompress}
const transient = new Set(['EAI_AGAIN','ECONNRESET','EPIPE','ETIMEDOUT','RELAY_CONNECT_TIMEOUT'])

// A generic connection reset is ambiguous after dispatch. Only a failure
// before dispatch, or an OS-level failure to connect, permits a paid retry.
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
      let sent=false,timer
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
        reject(Object.assign(new Error('transport_failed'),{code:err.code,unsent:!sent}))
      })
      request.once('close',()=>clearTimeout(timer))
      request.once('socket',socket=>{
        function dispatch(){
          if(signal?.aborted || request.destroyed || sent)return
          clearTimeout(timer)
          // The user may have disabled a site or exited during TLS setup.
          if(allowed && !allowed())return request.destroy(Object.assign(new Error('route_changed'),{code:'RELAY_ROUTE_CHANGED'}))
          sent=true
          timer=setTimeout(()=>timeout('RELAY_HEADER_TIMEOUT'),headerMs)
          request.setTimeout(idleMs,()=>timeout('RELAY_IDLE_TIMEOUT'))
          if(upload) {
            // Do not use pipeline here. An early upstream error must not
            // destroy the downstream HTTP socket before it receives the reply.
            body.once('error',err=>request.destroy(err))
            body.pipe(request)
          } else request.end(body)
        }
        if(request.reusedSocket || socket.authorized)dispatch()
        else socket.once('secureConnect',dispatch)
      })
      request.once('response', res => {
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
      if(!req.independent || !err.unsent || !transient.has(err.code) || req.signal?.aborted)throw err
      return once(req)
    }
  }
  open.close = () => {agent.destroy(); paid.destroy()}
  return open
}
