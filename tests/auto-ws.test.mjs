import {listenForFetch} from './loopback.mjs'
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
const rejection={type:'error',status:400,error:{code:'invalid_encrypted_content'}}
const reasoning={type:'reasoning',id:'rs_1',encrypted_content:'old',summary:[]}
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
  await listenForFetch(server)
  t.after(()=>{server.closeTunnels();server.close();upstream.close()})
  f.url='http://127.0.0.1:'+server.address().port+prefix+'/responses'
  f.open=(meta={},headers={})=>new Promise((resolve,reject)=>{
    const client=new WebSocket('ws://127.0.0.1:'+server.address().port+prefix+'/responses',{headers:{
      originator:'Codex Desktop',authorization:'Bearer subscription-key','chatgpt-account-id':account,
      'x-codex-turn-metadata':JSON.stringify({model,...meta}),...headers}})
    client.on('error',reject)
    client.once('upgrade',res=>{f.upgradeHeaders=res.headers})
    client.once('unexpected-response',(_req,res)=>{res.resume();resolve(res.statusCode)})
    client.once('open',()=>{f.peer=f.peers.at(-1);resolve(client)})
  })
  f.single=async meta=>{
    const count=f.peers.length
    const client=await f.open(meta)
    assert.equal(client.readyState,WebSocket.OPEN)
    assert.equal(f.peers.length,count,'only the local socket should open')
    client.close()
    await once(client,'close')
  }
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
  await f.single()
  assert.equal(checks,0,'HTTP-only routing skips WebSocket quota preparation')
  f.cfg.providers[0].excludeFromAuto=false
  f.prepare=null
  await f.single()
  f.balance(98)
  const ws=await f.open()
  assert.equal(f.target,'north.test')
  f.cfg.officialWebSocket=true
  f.cfg.providers[0].webSocket=false
  const closed=once(ws,'close')
  send(ws,user)
  await closed
  assert.equal(f.calls.length,0)
  await f.single()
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
  await f.single({model:alias})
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
  await f.single()
  f.prepare=(_account,automatic)=>{assert.ok(automatic);f.balance(10,98)}
  f.auth=false
  await f.single()
  f.auth=true
  f.cfg.providers[0].webSocket=false
  await f.single()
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
  await f.single()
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
  await f.single()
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
  await f.single()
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

test('a refusal after cancellation cannot force an automatic reconnect to a second site',{timeout:3000},async t=>{
  const f=await fixture(t)
  f.balance(96)
  const ws=await f.open()
  const cancel={type:'response.cancel'}
  await f.submit(ws)
  await f.submit(ws,cancel)
  const result=Promise.race([receive(ws),once(ws,'close').then(()=>null)])
  send(f.peer,limit)
  assert.equal((await result)?.error.code,'provider_error')
  assert.deepEqual(f.calls,[user,cancel])
  ws.close()
  const next=await f.open()
  assert.equal(f.target,'north.test')
  next.close()
})

test('unsuccessful completion frames cannot authorize a previous-response continuation',{timeout:3000},async t=>{
  const f=await fixture(t)
  for(const fields of [{status:'cancelled'},{status:'failed'},{error:{code:'server_error'}}]) {
    const ws=await f.open()
    await f.submit(ws)
    const event={type:'response.completed',response:{id:'resp_stale',...fields}}
    send(f.peer,event)
    assert.deepEqual(await receive(ws),event)
    const forwarded=Promise.race([once(f.peer,'message').then(()=>true),once(ws,'close').then(()=>false)])
    send(ws,{...user,previous_response_id:'resp_stale'})
    assert.equal(await forwarded,false)
  }
  assert.deepEqual(f.calls,[user,user,user])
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

test('native and paid WS keep call handles and recover a first-frame reasoning rejection only once',{timeout:5000},async t=>{
  const compact={type:'compaction',id:'cmp_old',encrypted_content:'keep'}
  const call={type:'custom_tool_call',id:'call_first',call_id:'call_first',name:'exec',input:'opaque'}
  const result={type:'custom_tool_call_output',call_id:call.call_id,output:'fixture'}
  const body={...user,input:[compact,reasoning,call,result]}
  for(const mode of ['official','north','auto']) {
    const f=await fixture(t)
    f.cfg.mode=mode
    const ws=await f.open()
    await f.submit(ws,body)
    const expected={...call,id:'ctc_first'}
    assert.deepEqual(f.calls[0].input,[compact,reasoning,expected,result])
    const retried=once(f.peer,'message')
    send(f.peer,rejection)
    await retried
    assert.deepEqual(f.calls[1].input,[compact,expected,result])
    send(f.peer,rejection)
    assert.deepEqual(await receive(ws),rejection)
    await f.submit(ws,body)
    const delta={type:'response.output_text.delta',delta:'seen'}
    send(f.peer,delta)
    assert.deepEqual(await receive(ws),delta)
    send(f.peer,rejection)
    assert.deepEqual(await receive(ws),rejection)
    assert.equal(f.calls.length,3)
    ws.close()
  }
})

test('WS recovers two distinct missing stateless reasoning IDs without altering the compaction',{timeout:5000},async t=>{
  const f=await fixture(t)
  const ws=await f.open()
  const compact={type:'compaction',id:'cmp_source',encrypted_content:'opaque'}
  const summary=[{type:'summary_text',text:'readable'}]
  const body={...user,store:false,input:[compact,...[1,2,3].map(n=>({...reasoning,id:'rs_'+n,summary}))]}
  await f.submit(ws,body)
  const missing=id=>({type:'error',status:404,error:{code:'item_not_found',message:"Item with id '"+id+"' not found."}})
  for(const id of ['rs_1','rs_2']){
    const received=once(f.peer,'message')
    send(f.peer,missing(id))
    await received
  }
  assert.deepEqual(f.calls[2].input,[compact,...[1,2,3].map(()=>({type:'reasoning',summary}))])
  send(f.peer,missing('rs_3'))
  assert.deepEqual(await receive(ws),missing('rs_3'))
  assert.equal(f.calls.length,3)
  ws.close()
})

test('delegated history uses full HTTP even when an old WS connection predates the setting',{timeout:5000},async t=>{
  const f=await fixture(t)
  f.cfg.mode='north'
  const ws=await f.open()
  f.cfg.providers[0]={...f.cfg.providers[0],compactTarget:'auto'}
  const closed=once(ws,'close')
  send(ws,{...user,input:[{type:'compaction_trigger'}]})
  await closed
  await f.single()
  assert.equal(f.calls.length,0)
})

test('WS remembers a successful recovery for the nested thread only and retains new reasoning',{timeout:5000},async t=>{
  const f=await fixture(t)
  f.cfg.mode='north'
  const ws=await f.open()
  const meta=thread_id=>({'x-codex-turn-metadata':JSON.stringify({thread_id})})
  const message={role:'user',content:'keep'}
  const body={...user,client_metadata:meta('first'),input:[reasoning,message]}
  await f.submit(ws,body)
  const retried=once(f.peer,'message')
  send(f.peer,rejection)
  await retried
  assert.deepEqual(f.calls[1].input,[message])
  send(f.peer,done)
  await receive(ws)
  const fresh={...reasoning,id:'rs_2',encrypted_content:'new'}
  await f.submit(ws,{...body,input:[...body.input,fresh]})
  assert.deepEqual(f.calls[2].input,[message,fresh])
  send(f.peer,done)
  await receive(ws)
  await f.submit(ws,{...body,client_metadata:meta('other')})
  assert.deepEqual(f.calls[3].input,body.input)
})

test('paid WS never retries a reasoning rejection after cancellation, usage or an account change',{timeout:5000},async t=>{
  const f=await fixture(t)
  f.cfg.mode='north'
  const ws=await f.open()
  const body={...user,input:[reasoning,{role:'user',content:'keep'}]}
  const cancel={type:'response.cancel'}
  const usage={input_tokens:5}
  for(const reason of ['cancel','prior usage','usage','account']) {
    await f.submit(ws,body)
    if(reason==='cancel')await f.submit(ws,cancel)
    if(reason==='prior usage') {
      const frame={type:'response.in_progress',response:{usage}}
      send(f.peer,frame)
      assert.deepEqual(await receive(ws),frame)
    }
    if(reason==='account')f.quota.identify('another-account')
    const error=reason==='usage'?{...rejection,usage}:rejection
    send(f.peer,error)
    assert.deepEqual(await receive(ws),error)
  }
  assert.deepEqual(f.calls,[body,cancel,body,body,body])
})

test('a compact refusal defers ambiguous automatic sockets to HTTP until cooldown expires',{timeout:5000},async t=>{
  const f=await fixture(t)
  f.balance(98)
  f.cfg.providers[0].compactEndpoint=true
  const ws=await f.open()
  const targets=[]
  f.http=async req=>{
    targets.push(new URL(req.url).hostname)
    const fail=req.url.endsWith('/compact')
    return {status:fail?404:200,headers:{},stream:Readable.from([Buffer.from(fail?'{"error":{"code":"endpoint_not_found"}}':'{}')])}
  }
  const headers={originator:'Codex Desktop',authorization:'Bearer sub','chatgpt-account-id':account}
  const submit=input=>fetch(f.url,{method:'POST',headers,body:JSON.stringify({model,input})})
  await (await fetch(f.url+'/compact',{method:'POST',headers,body:JSON.stringify({model,input:'test'})})).text()
  const closed=once(ws,'close')
  send(ws,user)
  await closed
  await f.single()
  await (await submit([{type:'compaction',encrypted_content:'opaque'}])).text()
  await (await submit('test')).text()
  assert.deepEqual(targets,['north.test','south.test','south.test','north.test'])
  assert.deepEqual(f.calls,[])
  f.advance(301)
  f.balance(98)
  const next=await f.open()
  assert.equal(f.target,'north.test')
  next.close()
})

test('enabling standalone compaction blocks the trigger on existing and new WS connections',{timeout:5000},async t=>{
  const f=await fixture(t)
  f.cfg.mode='north'
  const old=await f.open()
  f.cfg.providers[0]={...f.cfg.providers[0],compactEndpoint:true}
  await f.single({request_kind:'compaction'})
  for(const ws of [old,await f.open()]) {
    const closed=once(ws,'close')
    send(ws,{...user,stream:true,input:[{role:'user',content:'keep'},{type:'compaction_trigger'}]})
    await closed
  }
  assert.deepEqual(f.calls,[])
})

test('a provider owner conflict stays retryable without advancing the site or replaying history',async t=>{
  const f=await fixture(t)
  f.balance(98)
  const ws=await f.open()
  const conflict={type:'error',status:409,headers:{'x-request-id':'trace-123'},
    error:{message:'The proven encrypted agent owner is currently unavailable.'}}
  const body={...user,input:[reasoning]}
  await f.submit(ws,body)
  send(f.peer,conflict)
  const result=await receive(ws)
  assert.deepEqual(result,conflict)
  assert.deepEqual(f.reports.at(-1),['north','owner'])
  const next=await f.open()
  assert.equal(f.target,'north.test')
  await f.submit(next,body)
  const other={...conflict,error:{message:'Another request is still running'}}
  send(f.peer,other)
  assert.deepEqual(await receive(next),other)
  assert.deepEqual(f.calls,[body,body])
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
  assert.equal(result.status,400)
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

test('a trusted model hint permits native compaction and a temporary config gap does not disable WS',async t=>{
  const f=await fixture(t)
  f.cfg.mode='north'
  f.cfg.unavailable=true
  await f.single()
  delete f.cfg.unavailable
  const ws=await f.open({model:undefined,request_kind:'compaction'},{'x-codex-routing-hint':'model='+model})
  const compact={...user,input:[{type:'compaction_trigger'}]}
  await f.submit(ws,compact)
  assert.equal(f.target,'north.test')
  assert.deepEqual(f.calls,[compact])
})

test('only the same site can recover its HTTP turn state when WS resumes',async t=>{
  const f=await fixture(t)
  const state='x-codex-turn-state',turn={thread_id:'thread',turn_id:'turn'}
  f.cfg.mode='north'
  f.cfg.providers[0].webSocket=false
  f.http=()=>({status:200,headers:{[state]:'first','content-type':'text/event-stream'},
    stream:Readable.from([Buffer.from('data: '+JSON.stringify(done)+'\n\n')])})
  const client=await f.open(turn)
  const closed=once(client,'close')
  send(client,user)
  assert.deepEqual(await receive(client),done)
  await closed
  f.cfg.mode='south'
  const south=await f.open(turn)
  assert.equal(f.request[state],undefined)
  south.close()
  f.cfg.mode='north'
  f.cfg.providers[0].webSocket=true
  const north=await f.open(turn)
  assert.equal(f.request[state],'first')
  north.close()
})

test('a WS frame may echo only its own destination and turn state',async t=>{
  const f=await fixture(t)
  const state='x-codex-turn-state',meta='x-codex-turn-metadata'
  const turn={thread_id:'session',turn_id:'turn'}
  const submit=(ws,token,labels=turn)=>f.submit(ws,{...user,client_metadata:{[meta]:labels,[state]:token}})
  f.headers={[state]:'first'}
  const first=await f.open(turn)
  await submit(first,'first')
  assert.equal(f.calls.at(-1).client_metadata[state],'first')
  first.close()
  f.balance(98)
  f.headers={[state]:'second'}
  const next=await f.open(turn)
  await submit(next,'first')
  assert.equal(f.calls.at(-1).client_metadata[state],'second')
  send(f.peer,done)
  await receive(next)
  await submit(next,'first',{...turn,turn_id:'later'})
  assert.equal(f.calls.at(-1).client_metadata[state],undefined)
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
