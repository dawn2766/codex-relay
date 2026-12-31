import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {Readable} from 'node:stream'
import {WebSocket,WebSocketServer} from 'ws'
import {createRelay} from '../src/relay.mjs'
import {Quota} from '../src/quota.mjs'

const prefix='/12345678123456781234567812345678/codex',account='account',model='gpt-6'
const user={type:'response.create',model,prompt_cache_key:'thread',input:'input'}
const limit={type:'error',status:429,error:{code:'usage_limit_reached',resets_in_seconds:900}}
const done={type:'response.completed',response:{id:'resp_1'}}
const remoteInput=[{type:'message',content:[{type:'input_file',file_id:'file_remote'}]}]
const send=(socket,event)=>socket.send(JSON.stringify(event))
const receive=async socket=>JSON.parse((await once(socket,'message'))[0])

// A real local WS pair lets us count messages on both sides of the bridge.
// No credentials, timers or network requests outside the fixture.
async function fixture(t,autoPong=true) {
  const upstream=new WebSocketServer({host:'127.0.0.1',port:0,autoPong})
  await once(upstream,'listening')
  let now=1000
  const quota=new Quota(()=>now)
  quota.configure({fiveHour:5,week:2})
  const cfg={mode:'auto',login:'chatgpt',officialWebSocket:true,providers:['north','south'].map(id=>({
    id,webSocket:true,baseUrl:'https://'+id+'.test',key:'fixture-'+id}))}
  const f={cfg,quota,peers:[],calls:[],reports:[],headers:{},auth:true,
    advance:seconds=>{now+=seconds},
    balance:(used,week=15)=>quota.update({accountId:account,ordinaryUsageAllowed:true,rateLimits:{limitId:'codex',
      primary:{windowDurationMins:300,usedPercent:used,resetsAt:now+1800},
      secondary:{windowDurationMins:10080,usedPercent:week,resetsAt:now+86400}}})}
  f.balance(10)
  upstream.on('connection',peer=>{
    peer.on('error',()=>{})
    peer.on('message',bytes=>f.calls.push(JSON.parse(bytes)))
    f.peers.push(peer)
  })
  const server=createRelay({prefix,quota,settings:()=>cfg,send:req=>f.http(req),
    report:(site,kind,code,route)=>{f.reports.push([site,kind]);f.route=route},
    active:(...args)=>f.prepare?.(...args),authorize:async()=>f.auth,
    connect:async({url,headers,allowed})=>{
      assert.ok(allowed())
      f.target=new URL(url).hostname
      f.request=headers
      const peer=new WebSocket('ws://127.0.0.1:'+upstream.address().port)
      await once(peer,'open')
      return {peer,headers:f.headers}
    }})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeTunnels();server.close();upstream.close()})
  f.url='http://127.0.0.1:'+server.address().port+prefix+'/responses'
  f.open=(meta={})=>new Promise((resolve,reject)=>{
    const client=new WebSocket('ws://127.0.0.1:'+server.address().port+prefix+'/responses',{headers:{
      originator:'Codex Desktop',authorization:'Bearer subscription-key','chatgpt-account-id':account,
      'x-codex-turn-metadata':JSON.stringify({model,...meta})}})
    client.on('error',reject)
    client.once('upgrade',res=>{f.upgradeHeaders=res.headers})
    client.once('unexpected-response',(_req,res)=>{res.resume();resolve(res.statusCode)})
    client.once('open',()=>{f.peer=f.peers.at(-1);resolve(client)})
  })
  f.submit=async(client,body=user)=>{
    const received=once(f.peer,'message')
    send(client,body)
    await received
  }
  return f
}

test('HTTP is the default and opting in affects only the chosen destination',{timeout:5000},async t=>{
  const f=await fixture(t)
  delete f.cfg.officialWebSocket
  for(const p of f.cfg.providers)delete p.webSocket
  let checks=0
  f.prepare=()=>{checks++}
  assert.equal(await f.open(),426)
  f.cfg.providers[0].webSocket=true
  f.cfg.providers[0].excludeFromAuto=true
  assert.equal(await f.open(),426,'only a manual site supports WebSocket')
  assert.equal(checks,0,'HTTP-only routing skips WebSocket quota preparation')
  f.cfg.providers[0].excludeFromAuto=false
  f.prepare=null
  assert.equal(await f.open(),426,'subscription is still HTTP')
  f.balance(98)
  const ws=await f.open()
  assert.equal(f.target,'north.test')
  f.cfg.officialWebSocket=true
  f.cfg.providers[0].webSocket=false
  const closed=once(ws,'close')
  send(ws,user)
  await closed
  assert.equal(f.calls.length,0)
  assert.equal(await f.open(),426,'the first paid site is still HTTP')
  f.cfg.mode='official'
  const official=await f.open()
  assert.equal(f.target,'chatgpt.com')
  f.cfg.officialWebSocket=false
  const stopped=once(official,'close')
  send(official,user)
  await stopped
  assert.equal(f.calls.length,0)
})

test('recent inference distinguishes automatic WS and explicit manual-only HTTP for the same model',async t=>{
  const f=await fixture(t)
  f.balance(95)
  const [manual,auto]=f.cfg.providers
  Object.assign(manual,{webSocket:false,excludeFromAuto:true,models:[model]})
  const http=[]
  f.http=async req=>{
    http.push(new URL(req.url).hostname)
    const data=req.method==='GET'?{models:[{slug:model,visibility:'list'}]}:{}
    return {status:200,headers:{},stream:Readable.from([Buffer.from(JSON.stringify(data))])}
  }
  const headers={originator:'Codex Desktop',authorization:'Bearer sub','chatgpt-account-id':account}
  const {models}=await (await fetch(f.url.replace(/responses$/,'models'),{headers})).json()
  const alias=models[1].slug
  assert.equal(await f.open({model:alias}),426)
  const ws=await f.open()
  assert.equal(f.target,auto.id+'.test')
  await f.submit(ws)
  assert.equal(f.route,'auto')
  const response=await fetch(f.url,{method:'POST',headers,body:JSON.stringify({model:alias,input:'test'})})
  assert.equal(response.status,200)
  assert.equal(f.route,'model')
  assert.deepEqual(http,['chatgpt.com',manual.id+'.test'])
  assert.equal(f.calls.length,1)
})

test('WebSocket hints follow the requesting client and preserve live official updates',async t=>{
  const f=await fixture(t)
  f.cfg.officialModels=[model]
  f.http=async req=>({status:200,headers:{etag:JSON.stringify(req.headers.originator)},
    stream:Readable.from([Buffer.from(JSON.stringify({models:[{slug:model,visibility:'list'}]}))])})
  const list=async originator=>{
    const headers={originator,authorization:'Bearer sub','chatgpt-account-id':account}
    const reply=await fetch(f.url.replace(/responses$/,'models?client_version=0.180.0'),{headers})
    await reply.json()
    return reply.headers.get('etag')
  }
  const desktop=await list('Codex Desktop')
  assert.notEqual(await list('codex_cli_rs'),desktop)
  f.balance(95)
  f.headers={'x-models-etag':'"site"'}
  const site=await f.open()
  assert.equal(f.target,'north.test')
  assert.equal(f.upgradeHeaders['x-models-etag'],desktop)
  site.close()
  f.cfg.mode='official'
  f.headers={'x-models-etag':'"updated"'}
  const official=await f.open()
  assert.equal(f.target,'chatgpt.com')
  assert.match(f.upgradeHeaders['x-models-etag'],/^"relay-/)
  assert.notEqual(f.upgradeHeaders['x-models-etag'],desktop)
  official.close()
})

test('automatic handshake protects both reserves, waits for fresh usage and respects site order',async t=>{
  const f=await fixture(t)
  f.advance(181)
  assert.equal(await f.open(),426)
  f.prepare=(_account,automatic)=>{assert.ok(automatic);f.balance(10,98)}
  f.auth=false
  assert.equal(await f.open(),426)
  f.auth=true
  f.cfg.providers[0].webSocket=false
  assert.equal(await f.open(),426)
  assert.equal(f.peers.length,0)
  f.cfg.providers[0].webSocket=true
  const ws=await f.open()
  assert.equal(f.target,'north.test')
  assert.equal(f.request.authorization,'Bearer fixture-north')
  assert.equal(f.request['chatgpt-account-id'],undefined)
  f.cfg.providers.reverse()
  const closed=once(ws,'close')
  send(ws,user)
  await closed
  assert.equal(f.calls.length,0)
  const next=await f.open()
  assert.equal(f.target,'south.test')
  f.auth=false
  const revoked=once(next,'close')
  send(next,user)
  await revoked
  assert.equal(f.calls.length,0)
})

test('automatic strict reserve without a valid independent key never opens a paid or official socket',async t=>{
  const f=await fixture(t)
  f.balance(95)
  f.cfg.providers[0].key='subscription-key'
  f.cfg.providers[1].disabled=true
  f.cfg.strictReserve=true
  assert.equal(await f.open(),426)
  assert.equal(f.peers.length,0)
  f.cfg.strictReserve=false
  const ws=await f.open()
  assert.equal(f.target,'chatgpt.com')
  await f.submit(ws)
  assert.equal(f.calls.length,1)
})

test('excluding the active site leaves its reply intact and follows the next eligible transport',{timeout:5000},async t=>{
  const f=await fixture(t)
  f.balance(96)
  const ws=await f.open()
  assert.equal(f.target,'north.test')
  await f.submit(ws)
  const [north,south]=f.cfg.providers
  north.excludeFromAuto=true
  south.webSocket=false
  send(f.peer,done)
  assert.deepEqual(await receive(ws),done)
  const closed=once(ws,'close')
  send(ws,{...user,previous_response_id:'resp_1'})
  await closed
  assert.equal(await f.open(),426,'the next eligible site is HTTP-only')
  assert.equal(f.peers.length,1)
  south.webSocket=true
  const next=await f.open()
  assert.equal(f.target,'south.test')
  await f.submit(next)
  assert.deepEqual(f.calls,[user,user])
})

test('manual-only sites respect strict reserve and remain selectable in fixed mode',{timeout:5000},async t=>{
  const f=await fixture(t)
  f.balance(96)
  for(const site of f.cfg.providers)site.excludeFromAuto=true
  f.cfg.strictReserve=true
  assert.equal(await f.open(),426)
  assert.equal(f.peers.length,0)
  f.cfg.strictReserve=false
  const official=await f.open()
  assert.equal(f.target,'chatgpt.com')
  await f.submit(official)
  send(f.peer,limit)
  assert.deepEqual(await receive(official),limit)
  f.cfg.mode='north'
  const pinned=await f.open()
  assert.equal(f.target,'north.test')
  await f.submit(pinned)
  assert.deepEqual(f.calls,[user,user])
})

test('a parallel quota change between handshake and dispatch blocks the old route in both directions',async t=>{
  const f=await fixture(t)
  const first=await f.open()
  assert.equal(f.target,'chatgpt.com')
  f.prepare=()=>f.balance(97)
  const stopped=once(first,'close')
  send(first,user)
  await stopped
  f.prepare=null
  const next=await f.open()
  assert.equal(f.target,'north.test')
  f.advance(65)
  f.balance(10)
  const closed=once(next,'close')
  send(next,user)
  await closed
  assert.equal(f.calls.length,0)
})

test('cancellation during quota preparation prevents a paid submission',{timeout:3000},async t=>{
  const f=await fixture(t)
  f.balance(96)
  const ws=await f.open()
  const checking=Promise.withResolvers(),gate=Promise.withResolvers()
  f.prepare=()=>{checking.resolve();return gate.promise}
  const closed=once(ws,'close')
  send(ws,user)
  await checking.promise
  send(ws,{type:'response.cancel'})
  await closed
  gate.resolve()
  assert.deepEqual(f.calls,[])
})

test('a paid socket cannot forward a late error or accept input after it',{timeout:3000},async t=>{
  const f=await fixture(t)
  f.balance(96)
  const ws=await f.open()
  await f.submit(ws)
  await f.submit(ws,{type:'response.cancel'})
  const incomplete={type:'response.incomplete',response:{status:'cancelled'}}
  send(f.peer,incomplete)
  assert.deepEqual(await receive(ws),incomplete)
  const closed=once(ws,'close')
  ws.on('message',()=>assert.fail('unsolicited provider error reached the client'))
  send(f.peer,{type:'error',status:401,error:{message:'fixture-north'}})
  await closed
  assert.deepEqual(f.calls,[user,{type:'response.cancel'}])
})

test('remote IDs may stay on OpenAI but are never automatically handed to a paid site',async t=>{
  const f=await fixture(t)
  const first=await f.open()
  await f.submit(first,{...user,input:remoteInput})
  send(f.peer,done)
  await receive(first)
  await f.submit(first,{...user,previous_response_id:'resp_1'})
  send(f.peer,limit)
  assert.deepEqual(await receive(first),limit)
  const screenshot={type:'computer_call_output',call_id:'c',output:{type:'computer_screenshot',file_id:'file_saved'}}
  for(const input of [remoteInput,[screenshot]]) {
    const next=await f.open()
    assert.equal(f.target,'north.test')
    send(next,{...user,input})
    assert.equal((await receive(next)).status,400)
    assert.deepEqual(f.reports.at(-1),['north','context'])
  }
  assert.equal(f.calls.length,2)
})

test('a valid previous ID cannot bridge a different cache key or thread',async t=>{
  const f=await fixture(t)
  for(const patch of [{prompt_cache_key:'other'},{client_metadata:{thread_id:'other'}},
    {client_metadata:{'x-codex-turn-metadata':JSON.stringify({thread_id:'other'})}}]){
    const first=await f.open()
    await f.submit(first,user)
    send(f.peer,done)
    await receive(first)
    const closed=once(first,'close')
    send(first,{...user,...patch,previous_response_id:'resp_1'})
    await closed
  }
  assert.equal(f.calls.length,3)
})

test('changing mode during automatic output finishes that response and reroutes only the next request',{timeout:5000},async t=>{
  const f=await fixture(t)
  const ws=await f.open()
  await f.submit(ws)
  const delta={type:'response.output_text.delta',delta:'first'}
  send(f.peer,delta)
  assert.deepEqual(await receive(ws),delta)
  f.cfg.mode='south'
  send(f.peer,done)
  assert.deepEqual(await receive(ws),done)
  const closed=once(ws,'close')
  send(ws,{...user,previous_response_id:'resp_1'})
  await closed
  assert.equal(f.calls.length,1)
  const next=await f.open()
  assert.equal(f.target,'south.test')
  await f.submit(next)
  assert.deepEqual(f.calls,[user,user])
})

test('official-only WS records a quota refusal for later automatic turns without replaying it',async t=>{
  const f=await fixture(t)
  f.cfg.mode='official'
  const ws=await f.open()
  await f.submit(ws)
  send(f.peer,limit)
  assert.deepEqual(await receive(ws),limit)
  assert.equal(f.calls.length,1)
  f.cfg.mode='auto'
  const next=await f.open()
  assert.equal(f.target,'north.test')
  next.close()
})

test('only an explicit refusal before output can cause automatic failover',async t=>{
  const f=await fixture(t)
  const ws=await f.open()
  await f.submit(ws)
  const generic={type:'error',status:429,error:{code:'rate_limit_exceeded'}}
  send(f.peer,generic)
  assert.deepEqual(await receive(ws),generic)
  assert.equal(f.quota.decision(account,model),null)
  await f.submit(ws)
  const closed=once(ws,'close')
  send(f.peer,{...limit,headers:{'x-codex-active-limit':'special'}})
  await closed
  assert.equal(f.quota.decision(account,'gpt-other'),null)
  assert.equal(f.quota.decision(account,model).scoped,true)
  const paid=await f.open()
  assert.equal(f.target,'north.test')
  await f.submit(paid)
  const switched=once(paid,'close')
  send(f.peer,{type:'response.failed',response:{error:{code:'insufficient_quota'}}})
  await switched
  const last=await f.open()
  assert.equal(f.target,'south.test')
  await f.submit(last)
  send(f.peer,{type:'error',status:401,error:{message:'fixture-south'}})
  const result=await receive(last)
  assert.equal(result.status,403)
  assert.ok(!JSON.stringify(result).includes('fixture-south'))
  assert.equal(f.calls.length,4)
})

for(const [label,opening] of Object.entries({
  text:{type:'response.output_text.delta',delta:'part'},
  tool:{type:'response.output_item.added',item:{type:'function_call'}},
  usage:{type:'response.in_progress',response:{usage:{input_tokens_details:{cache_write_tokens:1}}}},
  unknown:{type:'new_vendor_event'}
}))test('forward the original refusal without Relay failover after '+label,async t=>{
  const f=await fixture(t)
  const ws=await f.open()
  await f.submit(ws)
  send(f.peer,opening)
  assert.deepEqual(await receive(ws),opening)
  send(f.peer,limit)
  assert.deepEqual(await receive(ws),limit)
  assert.ok(f.quota.decision(account,model))
  assert.equal(f.calls.length,1)
})

test('a paid response with cached token usage cannot advance to a second provider',async t=>{
  const f=await fixture(t)
  f.balance(96)
  const ws=await f.open()
  await f.submit(ws)
  send(f.peer,{...limit,response:{usage:{input_tokens_details:{cached_tokens:1}}}})
  assert.equal((await receive(ws)).error.code,'provider_error')
  assert.equal(f.calls.length,1)
  const again=await f.open()
  assert.equal(f.target,'north.test')
  again.close()
})

test('a dropped stream never triggers a Relay retry or changes the next provider',{timeout:5000},async t=>{
  const f=await fixture(t)
  f.balance(96)
  const ws=await f.open()
  await f.submit(ws)
  const closed=once(ws,'close')
  ws.on('message',()=>assert.fail('unexpected synthetic response'))
  f.peer.terminate()
  assert.equal((await closed)[0],1011)
  assert.equal(f.calls.length,1)
  assert.equal(f.peers.length,1)
  const next=await f.open()
  assert.equal(f.target,'north.test')
  for(const failure of [
    {type:'error',status:503,error:{code:'server_error'},headers:{'retry-after':'5'}},
    {type:'response.failed',response:{error:{code:'server_error',message:'Transient'}}}
  ]){
    await f.submit(next)
    send(f.peer,failure)
    assert.deepEqual(await receive(next),failure)
  }
  assert.equal(f.calls.length,3)
})

test('a silent idle socket expires without sending a model request',{timeout:5000},async t=>{
  t.mock.timers.enable({apis:['Date','setInterval']})
  const f=await fixture(t,false)
  const ws=await f.open()
  const ping=once(f.peer,'ping')
  t.mock.timers.tick(20000)
  await ping
  const closed=once(ws,'close')
  t.mock.timers.tick(20000)
  await closed
  assert.equal(f.calls.length,0)
})

test('an aging socket finishes its current generation but cannot accept the next delta',{timeout:5000},async t=>{
  t.mock.timers.enable({apis:['Date','setInterval']})
  const f=await fixture(t,false)
  const ws=await f.open()
  await f.submit(ws)
  t.mock.timers.tick(40000)
  t.mock.timers.setTime(55*60*1000)
  send(f.peer,done)
  assert.deepEqual(await receive(ws),done)
  const closed=once(ws,'close')
  send(ws,{...user,previous_response_id:'resp_1'})
  await closed
  assert.equal(f.calls.length,1)
})

test('an idle socket cannot forward the next request after sleep before the heartbeat runs',{timeout:5000},async t=>{
  t.mock.timers.enable({apis:['Date']})
  const f=await fixture(t)
  const ws=await f.open()
  t.mock.timers.tick(45000)
  const closed=once(ws,'close')
  send(ws,user)
  await closed
  assert.equal(f.calls.length,0)
})

test('a paid provider never receives speculative warmup, only the real turn',{timeout:5000},async t=>{
  const f=await fixture(t)
  f.balance(98)
  const warm=await f.open()
  assert.equal(f.target,'north.test')
  const closed=once(warm,'close')
  send(warm,{...user,generate:false,input:[{type:'message',role:'developer',content:'instructions'}]})
  await closed
  assert.deepEqual(f.calls,[])
  assert.deepEqual(f.reports,[])
  const real=await f.open()
  await f.submit(real)
  assert.equal(f.target,'north.test')
  assert.deepEqual(f.calls,[user])
})

test('a handshake state stays with its source even if Codex falls back before the first frame',async t=>{
  const f=await fixture(t)
  const turn={model,thread_id:'session',turn_id:'turn'}
  f.headers={'x-codex-turn-state':'official-route'}
  const ws=await f.open(turn)
  ws.close()
  await once(ws,'close')
  f.balance(96)
  let received
  f.http=req=>{
    received=req.headers
    return {status:200,headers:{},stream:Readable.from(['{}'])}
  }
  const res=await fetch(f.url,{method:'POST',headers:{originator:'Codex Desktop',authorization:'Bearer fixture',
    'chatgpt-account-id':account,'x-codex-turn-state':'official-route','x-codex-turn-metadata':JSON.stringify(turn)},
    body:JSON.stringify({model,input:'first',prompt_cache_key:'session'})})
  assert.equal(res.status,200)
  await res.text()
  assert.equal(received['x-codex-turn-state'],undefined)
})

test('a prewarmed WebSocket turn state cannot follow a tool result to a different HTTP provider',async t=>{
  const f=await fixture(t)
  const state='x-codex-turn-state',meta='x-codex-turn-metadata'
  const turn=JSON.stringify({model,thread_id:'session',turn_id:'turn'})
  f.headers={[state]:'upstream-private'}
  const ws=await f.open()
  await f.submit(ws,{...user,generate:false,input:[]})
  send(f.peer,{type:'response.completed',response:{id:'resp_warm',output:[]}})
  await receive(ws)
  assert.equal(f.reports.length,0)
  await f.submit(ws,{...user,client_metadata:{[meta]:turn}})
  send(f.peer,done)
  await receive(ws)
  f.balance(96)
  f.cfg.providers[0].webSocket=false
  const requests=[]
  f.http=req=>{
    requests.push(req)
    return {status:200,headers:{[state]:'new-state'},stream:Readable.from(['{}'])}
  }
  for(let i=0;i<2;i++) {
    const result=await fetch(f.url,{method:'POST',headers:{originator:'Codex Desktop',authorization:'Bearer fixture',
      'chatgpt-account-id':account,[state]:'upstream-private',[meta]:turn},
      body:JSON.stringify({model,input:[{type:'function_call_output',call_id:'call',output:'result'}]})})
    assert.equal(result.status,200)
    await result.text()
  }
  assert.deepEqual(requests.map(req=>req.headers[state]),[undefined,'new-state'])
  assert.ok(requests.every(req=>req.url==='https://north.test/responses'))
})
