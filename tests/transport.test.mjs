import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import {PassThrough} from 'node:stream'
import {gzipSync} from 'node:zlib'
import {relayHeaders,readBody} from '../src/protocol.mjs'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,readFileSync,unlinkSync,rmdirSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {transport} from '../src/transport.mjs'
import {createRelay} from '../src/relay.mjs'
import {Quota} from '../src/quota.mjs'

async function start(t,server,options={}) {
  const sockets=new Set()
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s))})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const open=transport(options.proxy??'',{connectMs:2000,idleMs:2000,...options})
  t.after(()=>{open.close();server.close();for(const s of sockets)s.destroy()})
  return (allowed,headers,extra)=>open({url:'https://127.0.0.1:'+server.address().port,method:'POST',
    body:Buffer.from('test'),allowed,headers,...extra})
}

test('one connection attempt on handshake reset, no hidden retries',async t=>{
  let attempts=0
  const open=await start(t,net.createServer(socket=>{attempts++;socket.destroy()}))
  await assert.rejects(open(),err=>{
    assert.equal(err.unsent,true)
    return true
  })
  assert.equal(attempts,1)
})

test('a stalled handshake is bounded without submitting a request',async t=>{
  let attempts=0
  const open=await start(t,net.createServer(()=>attempts++),{connectMs:100})
  await assert.rejects(open(),err=>err.unsent && err.code==='RELAY_CONNECT_TIMEOUT')
  assert.equal(attempts,1)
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
test('only switchable desktop WebSockets fall back to HTTP, official tunnels relay both ways and close',
  {timeout:7000},async t=>{
  const tls=localCertificate(t)
  if(!tls)return
  const upstream=https.createServer(tls)
  const targets=[]
  upstream.on('upgrade',(req,socket,head)=>{
    socket.on('error',()=>socket.destroy())
    assert.equal(req.headers.authorization,'Bearer fixture')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: fixture\r\n\r\nhello')
    if(head.length)socket.write(head)
    socket.pipe(socket)
  })
  const open=await start(t,upstream,{ca:tls.cert})
  const prefix='/0123456789abcdef0123456789abcdef/codex'
  const server=createRelay({prefix,quota:new Quota(),settings:()=>({mode:'fixed',login:'chatgpt'}),send:req=>{
    targets.push(req.url)
    return open(null,null,{...req,body:undefined,url:'https://127.0.0.1:'+upstream.address().port})
  }})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeTunnels();server.close()})
  const upgrade=(path,originator,account='acct',source='user')=>new Promise((resolve,reject)=>{
    const headers={authorization:'Bearer fixture','chatgpt-account-id':account,originator,
      'x-codex-turn-metadata':JSON.stringify({thread_source:source}),
      connection:'Upgrade',upgrade:'websocket','sec-websocket-key':'dGhlIHNhbXBsZSBub25jZQ==','sec-websocket-version':'13'}
    const req=http.request('http://127.0.0.1:'+server.address().port+prefix+path,{headers})
    req.on('error',reject)
    req.on('response',res=>{res.resume();resolve(res.statusCode)})
    req.on('upgrade',(res,socket,head)=>resolve({res,socket,head}))
    req.end()
  })
  assert.equal(await upgrade('/responses','Codex Desktop'),426)
  assert.equal(await upgrade('/responses',''),426)
  assert.equal(await upgrade('/realtime','Codex Desktop',''),403)
  const closed=[]
  const official=[['/responses','codex_cli_rs'],['/realtime?voice=1','Codex Desktop'],
    ['/responses','Codex Desktop','title_generation'],['/responses','Codex Desktop','composer_predictions']]
  for(const [path,origin,source] of official) {
    const {res,socket,head}=await upgrade(path,origin,'acct',source)
    assert.equal(res.headers['sec-websocket-protocol'],'fixture')
    let bytes=head.toString()
    socket.write('ping')
    while(bytes.length<9)bytes+=(await once(socket,'data'))[0]
    assert.equal(bytes,'helloping')
    closed.push(once(socket,'close'))
  }
  assert.deepEqual(targets,official.map(([path])=>'https://chatgpt.com/backend-api/codex'+path))
  server.closeTunnels()
  await Promise.all(closed)
})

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
    {body})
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
    const source={authorization:'Bearer account-private',cookie:'secret=1'}
    if(value)source['user-agent']=value
    const headers=relayHeaders(source,[])
    const result=await open(undefined,{...headers,authorization:'Bearer test-site'})
    result.stream.resume()
    await once(result.stream,'end')
  }
  assert.equal(seen[0]['user-agent'],ua)
  assert.ok(!Object.hasOwn(seen[1],'user-agent'))
  assert.ok(seen.every(h=>h.authorization==='Bearer test-site' && !h.cookie))
})

test('HTTPS reuses a healthy socket and never repeats a POST after reset or timeout',async t=>{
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
  const open=await start(t,server,{ca:tls.cert,idleMs:350})
  for(let i=0;i<2;i++){
    const res=await open()
    assert.equal(res.status,200)
    res.stream.resume()
    await once(res.stream,'end')
  }
  await assert.rejects(open(),e=>!e.unsent && e.code==='ECONNRESET')
  await assert.rejects(open(),e=>!e.unsent && e.code==='RELAY_IDLE_TIMEOUT')
  assert.equal(requests,4)
  assert.equal(sockets,2)
  await assert.rejects(open(()=>false),e=>e.unsent && e.code==='RELAY_ROUTE_CHANGED')
  assert.equal(requests,4)
})

test('large partial uploads are never resubmitted by the gateway',{timeout:10000},async t=>{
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
  const open=await start(t,server,{ca:tls.cert,idleMs:5000})
  await assert.rejects(open(undefined,{}, {body}),e=>!e.unsent)
  assert.equal(attempts,1)
  assert.equal(complete,0)
})

test('provisional headers without final status cannot trigger a gateway retry',{timeout:5000},async t=>{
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
  await assert.rejects(open(),e=>!e.unsent && e.code==='ECONNRESET')
  assert.equal(count,1)
})

test('one POST over a single TLS proxy tunnel, including on reset',{timeout:8000},async t=>{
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
  await assert.rejects(open(undefined,{}, {body}),e=>!e.unsent)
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
