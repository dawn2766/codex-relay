import https from 'node:https'
import { createBrotliDecompress, createGunzip, createInflate, createZstdDecompress } from 'node:zlib'
import { pipeline } from 'node:stream'

const decompressors = {gzip:createGunzip,deflate:createInflate,br:createBrotliDecompress,zstd:createZstdDecompress}

export function transport(proxy) {
  const agent = new https.Agent({
    keepAlive:true, maxFreeSockets:8, maxSockets:48, timeout:300000,
    ...(proxy ? {proxyEnv:{HTTPS_PROXY:proxy}} : {})
  })
  function open({url,method,headers,body,signal}) {
    // Fixed HTTPS destinations only. No redirect following, cookie jar or
    // forwarding of local proxy auth. Each host has its own connection pool.
    return new Promise((resolve,reject) => {
      const request = https.request(url, {
        method, agent, signal, rejectUnauthorized:true,
        headers:{...headers,...(body.length || method === 'POST' ? {'content-length':body.length} : {})}
      })
      const timer = setTimeout(() => request.destroy(new Error('connect_timeout')), 90000)
      request.setTimeout(300000, () => request.destroy(new Error('stream_timeout')))
      request.on('error', err => { clearTimeout(timer); reject(err) })
      request.on('response', res => {
        clearTimeout(timer)
        const h = {...res.headers}
        let stream = res
        const enc = h['content-encoding']
        if (Object.hasOwn(decompressors,enc)) {
          stream = decompressors[enc]()
          pipeline(res,stream,()=>{})
          delete h['content-encoding']
          delete h['content-length']
        }
        resolve({status:res.statusCode,headers:h,stream})
      })
      request.end(body)
    })
  }
  open.close = () => agent.destroy()
  return open
}
