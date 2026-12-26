import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import {PassThrough} from 'node:stream'
import {gzipSync} from 'node:zlib'
import {readBody} from '../src/protocol.mjs'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,readFileSync,unlinkSync,rmdirSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {transport,deliveryError} from '../src/transport.mjs'
import {desktopAgent,relayHeaders} from '../src/protocol.mjs'

async function start(t,server,options={}) {
  const sockets=new Set()
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s))})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const open=transport(options.proxy??'',{connectMs:2000,headerMs:2000,...options})
  t.after(()=>{open.close();server.close();for(const s of sockets)s.destroy()})
  return (allowed,headers,extra)=>open({url:'https://127.0.0.1:'+server.address().port,method:'POST',
    body:Buffer.from('test'),independent:true,allowed,headers,...extra})
}

test('one fresh retry on handshake reset, without submitting an HTTP request',async t=>{
  let attempts=0
  const open=await start(t,net.createServer(socket=>{attempts++;socket.destroy()}))
  await assert.rejects(open(),err=>{
    assert.deepEqual(deliveryError(err),{unsent:true,reason:'reset'})
    return true
  })
  assert.equal(attempts,2)
})

test('a stalled handshake is bounded, cancelled before dispatch and retried only once',async t=>{
  let attempts=0
  const open=await start(t,net.createServer(()=>attempts++),{connectMs:100})
  await assert.rejects(open(),err=>err.unsent && err.code==='RELAY_CONNECT_TIMEOUT')
  assert.equal(attempts,2)
})

test('only use scoped transport evidence for a connection reset',()=>{
  assert.equal(deliveryError({code:'ECONNRESET'}).unsent,false)
  assert.equal(deliveryError({code:'ENOTFOUND',unsent:false}).unsent,false)
  assert.equal(deliveryError({code:'ECONNREFUSED'}).unsent,true)
  assert.equal(deliveryError({code:'ECONNREFUSED'},true).unsent,false)
})

function localCertificate(t) {
  const dir=mkdtempSync(join(tmpdir(),'relay-local-tls-'))
  const cert=join(dir,'local.crt'),key=join(dir,'local.key')
  const conf=join(dir,'openssl.cnf')
  try {
    writeFileSync(conf,'[req]\ndistinguished_name=dn\n[dn]\n')
    execFileSync('openssl',['req','-config',conf,'-x509','-newkey','rsa:2048','-nodes','-days','1',
      '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],
      {stdio:'ignore',windowsHide:true})
    return {cert:readFileSync(cert),key:readFileSync(key)}
  }catch(e){
    if(e.code==='ENOENT')return t.skip('Local TLS tests require OpenSSL')
    throw e
  }finally{
    for(const f of [cert,key,conf])if(existsSync(f))unlinkSync(f)
    rmdirSync(dir)
  }
}
test('TLS passthrough preserves compressed bytes, original length and upload backpressure',{timeout:7000},async t=>{
  const tls=localCertificate(t)
  if(!tls)return
  const bytes=gzipSync('A streamed request')
  const first=Promise.withResolvers()
  const server=https.createServer(tls,async(req,res)=>{
    const chunks=[]
    for await(const chunk of req){first.resolve();chunks.push(chunk)}
    assert.deepEqual(Buffer.concat(chunks),bytes)
    assert.equal(req.headers['content-length'],String(bytes.length))
    assert.equal(req.headers['content-encoding'],'gzip')
    res.writeHead(200,{'content-encoding':'gzip','content-length':bytes.length})
    res.end(bytes)
  })
  const open=await start(t,server,{ca:tls.cert})
  const body=new PassThrough()
  const pending=open(undefined,{'content-encoding':'gzip','content-length':String(bytes.length)},
    {body,independent:false,passthrough:true})
  body.write(bytes.subarray(0,4))
  await first.promise
  body.end(bytes.subarray(4))
  const result=await pending
  assert.equal(result.headers['content-encoding'],'gzip')
  assert.equal(result.headers['content-length'],String(bytes.length))
  assert.deepEqual(await readBody(result.stream),bytes)
})

test('local HTTPS upstream receives only the incoming User-Agent or none, with independent authentication',async t=>{
  const tls=localCertificate(t)
  if(!tls)return
  const seen=[]
  const server=https.createServer(tls,(req,res)=>{
    seen.push(req.headers)
    req.resume()
    res.end('ok')
  })
  const open=await start(t,server,{ca:tls.cert})
  const ua='Codex Desktop/0.180.0 (Windows 10.0; x86_64)'
  for(const value of [ua,undefined]) {
    const source={'user-agent':value,authorization:'Bearer account-private',cookie:'secret=1'}
    const result=await open(undefined,relayHeaders('test-site',desktopAgent(source,{},[])))
    result.stream.resume()
    await once(result.stream,'end')
  }
  assert.equal(seen[0]['user-agent'],ua)
  assert.ok(!Object.hasOwn(seen[1],'user-agent'))
  assert.ok(seen.every(h=>h.authorization==='Bearer test-site' && !h.cookie))
})

test('independent HTTPS uses fresh sockets and does not retry on a reset or timeout after POST',async t=>{
  const tls=localCertificate(t)
  if(!tls)return
  let requests=0,sockets=0
  const server=https.createServer(tls,(req,res)=>{
    req.resume()
    req.on('end',()=>{
      requests++
      if(requests===3)return req.socket.destroy()
      if(requests===4)return
      res.end('ok')
    })
  })
  server.on('secureConnection',()=>sockets++)
  const open=await start(t,server,{ca:tls.cert,headerMs:350})
  for(let i=0;i<2;i++){
    const res=await open()
    assert.equal(res.status,200)
    res.stream.resume()
    await once(res.stream,'end')
  }
  await assert.rejects(open(),e=>!e.unsent && !e.partial && e.resetBeforeReply && e.code==='ECONNRESET')
  await assert.rejects(open(),e=>!e.unsent && !e.resetBeforeReply && e.code==='RELAY_HEADER_TIMEOUT')
  assert.equal(requests,4)
  assert.equal(sockets,4)
  await assert.rejects(open(()=>false),e=>e.unsent && e.code==='RELAY_ROUTE_CHANGED')
  assert.equal(requests,4)
})

test('large paid upload recovers on a fresh socket only while its tail has never been queued',{timeout:10000},async t=>{
  const tls=localCertificate(t)
  if(!tls)return
  const body=Buffer.from(JSON.stringify({input:'x'.repeat(12*1024*1024)}))
  let attempts=0, complete=0
  const server=https.createServer(tls,async(req,res)=>{
    assert.equal(req.headers['content-length'],String(body.length))
    assert.equal(req.headers['transfer-encoding'],undefined)
    if(++attempts===1)return req.socket.destroy()
    const bytes=await readBody(req)
    assert.ok(bytes.equals(body))
    complete++
    res.end('ok')
  })
  const open=await start(t,server,{ca:tls.cert,headerMs:5000})
  const result=await open(undefined,{}, {body})
  assert.equal((await readBody(result.stream)).toString(),'ok')
  assert.equal(attempts,2)
  assert.equal(complete,1)
})

test('provisional headers count as reply bytes, even when no final status arrives',{timeout:5000},async t=>{
  const tls=localCertificate(t)
  if(!tls)return
  let count=0
  const server=https.createServer(tls,(req,res)=>{
    count++
    req.resume()
    req.once('end',()=>{
      res.writeProcessing()
      setTimeout(()=>req.socket.destroy(),50)
    })
  })
  const open=await start(t,server,{ca:tls.cert})
  await assert.rejects(open(),e=>!e.unsent && !e.partial && !e.resetBeforeReply && e.code==='ECONNRESET')
  assert.equal(count,1)
})

test('a proxy tunnel and TLS handshake do not count as a reply to the paid POST',{timeout:8000},async t=>{
  const tls=localCertificate(t)
  if(!tls)return
  const body=Buffer.from(JSON.stringify({input:'t'.repeat(512*1024)}))
  let tunnels=0, complete=0
  const upstream=https.createServer(tls,async(req,res)=>{
    assert.ok((await readBody(req)).equals(body))
    complete++
    req.socket.destroy()
  })
  const proxy=http.createServer()
  proxy.on('connect',(req,client,head)=>{
    assert.equal(req.url,'127.0.0.1:'+upstream.address().port)
    tunnels++
    const peer=net.connect(upstream.address().port,'127.0.0.1',()=>{
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if(head.length)peer.write(head)
      client.pipe(peer).pipe(client)
    })
    client.on('error',()=>peer.destroy())
    peer.on('error',()=>client.destroy())
    peer.on('close',()=>client.destroy())
    client.on('close',()=>peer.destroy())
  })
  proxy.listen(0,'127.0.0.1')
  await once(proxy,'listening')
  t.after(()=>proxy.close())
  const open=await start(t,upstream,{ca:tls.cert,proxy:'http://127.0.0.1:'+proxy.address().port})
  await assert.rejects(open(undefined,{}, {body}),e=>e.resetBeforeReply && !e.partial && !e.unsent)
  assert.equal(tunnels,1)
  assert.equal(complete,1)
})

test('an early server refusal stops a large upload without negotiating another POST',{timeout:7000},async t=>{
  const tls=localCertificate(t)
  if(!tls)return
  const body=Buffer.alloc(8*1024*1024,97)
  let count=0
  const server=https.createServer(tls,(req,res)=>{
    count++
    req.resume()
    res.writeHead(413,{'connection':'close'})
    // Flush the refusal before closing a socket with pending upload bytes.
    res.write('too large')
    setTimeout(()=>res.end(),100)
  })
  const open=await start(t,server,{ca:tls.cert})
  const result=await open(undefined,{}, {body})
  assert.equal(result.status,413)
  assert.equal((await readBody(result.stream)).toString(),'too large')
  assert.equal(count,1)
})
