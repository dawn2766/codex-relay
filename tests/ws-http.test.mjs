import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {PassThrough,Readable} from 'node:stream'
import {gzipSync} from 'node:zlib'
import {WebSocket} from 'ws'
import {createRelay} from '../src/relay.mjs'
import {Quota} from '../src/quota.mjs'

const prefix='/12345678123456781234567812345678/codex',model='gpt-6'
const meta='x-codex-turn-metadata',state='x-codex-turn-state'
const turn=JSON.stringify({model,thread_id:'thread',turn_id:'turn',request_kind:'turn'})
const user={type:'response.create',model,stream:true,store:false,prompt_cache_key:'thread',input:'hello'}
const delta={type:'response.output_text.delta',delta:'开始'}
const done={type:'response.completed',response:{id:'resp_1',status:'completed'}}
const frame=event=>'data: '+JSON.stringify(event)+'\r\n\r\n'
const reply=(stream,headers={})=>({status:200,headers:{'content-type':'text/event-stream',...headers},stream})

// The selected site is HTTP-only. The other site's opt-in keeps the local
// connection upgradeable, without giving it any of the conversation.
async function fixture(t,respond) {
  const cfg={mode:'first',login:'chatgpt',providers:['first','other'].map(id=>({
    id,webSocket:id==='other',key:'fixture-'+id,baseUrl:'https://'+id+'.test'}))}
  const requests=[],quota=new Quota()
  quota.identify('account')
  let upgrades=0
  const relay=createRelay({prefix,settings:()=>cfg,quota,
    connect:()=>{upgrades++;throw new Error('unexpected upstream upgrade')},
    send:req=>{requests.push(req);return respond(req)}})
  relay.listen(0,'127.0.0.1')
  await once(relay,'listening')
  t.after(()=>{relay.closeTunnels();relay.close();assert.equal(upgrades,0)})
  async function submit(body=user,handshake=turn) {
    const ws=new WebSocket('ws://127.0.0.1:'+relay.address().port+prefix+'/responses',{headers:{
      originator:'Codex Desktop',authorization:'Bearer subscription','chatgpt-account-id':'account',
      'openai-beta':'responses_websockets=2026-02-06',[meta]:handshake,[state]:'foreign'}})
    await once(ws,'open')
    const events=[],closed=once(ws,'close').then(([code])=>code)
    ws.on('message',(bytes,binary)=>{assert.equal(binary,false);events.push(JSON.parse(bytes))})
    if(body)ws.send(JSON.stringify(body))
    return {ws,events,closed}
  }
  return {relay,requests,submit,cfg,quota}
}

test('a real turn on a speculative handshake uses HTTP metadata and only its own site state',{timeout:5000},async t=>{
  const f=await fixture(t,()=>reply(Readable.from([Buffer.from(frame(done))]),{[state]:'first-state'}))
  const client_metadata={[meta]:turn,thread_id:'thread'}
  const body={...user,client_metadata:{...client_metadata,[state]:'foreign','x-codex-ws-stream-request-start-ms':'123',
    ws_request_header_x_openai_internal_codex_responses_lite:'true'}}
  for(const handshake of [JSON.stringify({model,request_kind:'prewarm'}),turn]) {
    const {events,closed}=await f.submit(body,handshake)
    assert.equal(await closed,1000)
    assert.deepEqual(events,[done])
  }
  assert.deepEqual(f.requests.map(r=>r.headers[state]),[undefined,'first-state'])
  for(const {url,method,headers,body} of f.requests) {
    assert.equal(url,'https://first.test/responses')
    assert.equal(method,'POST')
    assert.equal(headers.authorization,'Bearer fixture-first')
    assert.equal(headers[meta],turn)
    assert.equal(headers['x-openai-internal-codex-responses-lite'],'true')
    assert.equal(headers.accept,'text/event-stream')
    assert.match(headers['content-type'],/^application\/json/)
    assert.ok(!Object.keys(headers).some(k=>/^(sec-websocket-|upgrade|openai-beta|chatgpt-)/.test(k)))
    const {type,...expected}=user
    assert.deepEqual(JSON.parse(body),{...expected,client_metadata})
  }
  const anonymous=await f.submit(user,JSON.stringify({model}))
  assert.equal(await anonymous.closed,1000)
  assert.equal(f.requests.at(-1).headers[state],undefined,'no turn ID means no known state')
})

test('an official 200 without Content-Type streams before EOF on a mixed route',{timeout:5000},async t=>{
  const stream=new PassThrough()
  const f=await fixture(t,()=>({status:200,headers:{'x-codex-primary-used-percent':'15'},stream}))
  f.cfg.mode='auto'
  const {ws,events,closed}=await f.submit()
  const first=once(ws,'message')
  stream.write('ev')
  await new Promise(resolve=>setImmediate(resolve))
  stream.write('ent: response.output_text.delta\r\n'+frame(delta))
  await first
  assert.deepEqual(events,[delta])
  stream.write(frame(done))
  assert.equal(await closed,1000)
  assert.deepEqual(events,[delta,done])
  assert.deepEqual(f.requests.map(r=>r.url),['https://chatgpt.com/backend-api/codex/responses'])
  assert.equal(JSON.parse(f.requests[0].body).prompt_cache_key,user.prompt_cache_key)
  stream.destroy()
})

test('an untyped first packet can end the turn without leaving the upstream open',{timeout:5000},async t=>{
  for(const encoding of [undefined,'gzip']) {
    const stream=new PassThrough()
    t.after(()=>stream.destroy())
    const f=await fixture(t,()=>({status:200,headers:{'content-encoding':encoding},stream}))
    f.cfg.mode='official'
    const {events,closed}=await f.submit()
    stream.write(encoding?gzipSync(frame(done)):frame(done))
    assert.equal(await closed,1000)
    assert.deepEqual(events,[done])
    assert.equal(stream.destroyed,true)
  }
})

test('untyped Responses accept split fields and compressed streams but not JSON or error pages',{timeout:5000},async t=>{
  const raw=Buffer.from(frame(delta)+frame(done))
  for(const [parts,headers,valid] of [
    [[raw.subarray(0,1),raw.subarray(1)],{},true],
    [[gzipSync(': ping\n\n'+raw)],{'content-encoding':'gzip'},true],
    [[Buffer.from('<html>not a response</html>')],{},false],
    [[Buffer.from('{"status":"completed","output":[]}')],{},false],
    [[raw],{'content-type':'application/json'},false],
    [[],{},false]
  ]) {
    const f=await fixture(t,()=>({status:200,headers,stream:Readable.from(parts)}))
    f.cfg.mode='official'
    const {events,closed}=await f.submit()
    assert.equal(await closed,1000)
    if(valid)assert.deepEqual(events,[delta,done])
    else {
      assert.deepEqual(events.map(e=>e.type),['error'])
      assert.equal(events[0].status,400)
    }
    assert.equal(f.requests.length,1)
  }
})

test('an untyped official opening only fails over on an explicit unused quota refusal',{timeout:5000},async t=>{
  const error={code:'usage_limit_reached',resets_in_seconds:1800}
  const failure={type:'response.failed',response:{status:'failed',error}}
  for(const [raw,reroute] of [[frame(failure),true],[JSON.stringify({error}),true],[frame(delta)+frame(failure),false]]) {
    const f=await fixture(t,req=>new URL(req.url).hostname==='chatgpt.com'?
      {status:200,headers:{},stream:Readable.from([Buffer.from(raw)])}:reply(Readable.from([Buffer.from(frame(done))])))
    f.cfg.mode='auto'
    const {events,closed}=await f.submit()
    assert.equal(await closed,1000)
    assert.deepEqual(events,reroute?[done]:[delta,failure])
    assert.deepEqual(f.requests.map(r=>new URL(r.url).hostname),reroute?['chatgpt.com','first.test']:['chatgpt.com'])
    assert.ok(f.quota.decision('account',model))
  }
})

test('split gzip SSE preserves multiline data, UTF-8 and events larger than the quota observer limit',{timeout:5000},async t=>{
  const large={...delta,delta:'response.completed'+'传输🌱'.repeat(20000)}
  const data=': ping\r\n\r\nevent: delta\r\ndata: {"type":"'+delta.type+'",\r\ndata: "delta":"开始"}\r\n\r\n'
  const gzip=gzipSync(data+frame({type:'codex.rate_limits'})+frame(large)+frame(done)+'data: [DONE]\n\n',{level:0})
  const split=gzip.indexOf('开')+1
  assert.ok(split>0)
  const f=await fixture(t,()=>reply(Readable.from([gzip.subarray(0,split),gzip.subarray(split)]),{'content-encoding':'gzip'}))
  const {events,closed}=await f.submit()
  assert.equal(await closed,1000)
  assert.deepEqual(events,[delta,large,done])
})

test('a warmup or a delta never starts a paid HTTP request',{timeout:5000},async t=>{
  const f=await fixture(t,()=>assert.fail('no upstream request expected'))
  for(const patch of [{generate:false},{previous_response_id:'resp_other'}])await (await f.submit({...user,...patch})).closed
  assert.equal(f.requests.length,0)
})

test('JSON errors retain request failures but hide the site key and subscription-like errors',{timeout:5000},async t=>{
  const error={type:'invalid_request_error',code:'invalid_value',message:'invalid model setting'}
  for(const status of [400,401]) {
    const data=status===400?error:{code:'invalid_api_key',message:'fixture-first'}
    const f=await fixture(t,()=>({status,headers:{'content-type':'application/json'},
      stream:Readable.from([Buffer.from(JSON.stringify({error:data}))])}))
    const {events,closed}=await f.submit()
    await closed
    assert.equal(events.length,1)
    assert.equal(events[0].type,'error')
    assert.ok(status===401?[400,403].includes(events[0].status):events[0].status===400)
    if(status===400)assert.deepEqual(events[0].error,error)
    else assert.doesNotMatch(JSON.stringify(events),/fixture-first|invalid_api_key/)
  }
})

test('bridged errors preserve upstream status, request ID and retry hints',{timeout:5000},async t=>{
  const error={type:'rate_limit_error',message:'Busy'}
  const f=await fixture(t,()=>({status:429,headers:{'content-type':'application/json','x-request-id':'trace','retry-after':'4'},
    stream:Readable.from([Buffer.from(JSON.stringify({error}))])}))
  const {events,closed}=await f.submit()
  await closed
  assert.deepEqual(events,[{type:'error',status:429,error,headers:{'x-request-id':'trace','retry-after':'4'}}])
  assert.equal(f.requests.length,1)
})

test('paid SSE hides key errors and preserves ordinary error events',{timeout:5000},async t=>{
  for(const [status,message] of [[401,'fixture-first'],[422,'Invalid input']]) {
    const failure={type:'error',status,error:{message}}
    const f=await fixture(t,()=>reply(Readable.from([Buffer.from(frame(failure))])))
    const {events,closed}=await f.submit()
    assert.equal(await closed,1000)
    if(status===422)assert.deepEqual(events,[failure])
    else {
      assert.equal(events[0].status,400)
      assert.equal(events[0].error.code,'provider_error')
    }
    assert.doesNotMatch(JSON.stringify(events),/fixture-first/)
    assert.equal(f.requests.length,1)
  }
})

test('a truncated HTTP stream neither fabricates success nor resubmits the turn',{timeout:5000},async t=>{
  const f=await fixture(t,()=>reply(Readable.from([Buffer.from(frame(delta)+'data: {"type":"response.com')])))
  const {events,closed}=await f.submit()
  assert.notEqual(await closed,1000)
  assert.deepEqual(events,[delta])
  assert.equal(f.requests.length,1)
})

test('cancellation, disconnect or a second create aborts the only HTTP generation',{timeout:5000},async t=>{
  for(const action of [{type:'response.cancel'},null,user]) {
    const stream=new PassThrough()
    const f=await fixture(t,()=>reply(stream))
    const {ws,closed}=await f.submit()
    stream.write(frame(delta))
    await once(ws,'message')
    const aborted=once(f.requests[0].signal,'abort')
    if(action)ws.send(JSON.stringify(action))
    else ws.terminate()
    await Promise.all([aborted,closed])
    assert.equal(f.requests.length,1)
    stream.destroy()
  }
})

test('draining preserves the active generation and closes on the terminal event before HTTP EOF',{timeout:5000},async t=>{
  const stream=new PassThrough()
  const f=await fixture(t,()=>reply(stream))
  const {ws,closed,events}=await f.submit()
  stream.write(frame(delta))
  await once(ws,'message')
  const idle=await f.submit(null)
  f.relay.closeIdleModels()
  await idle.closed
  f.relay.closeTunnels(true)
  stream.write(frame(done))
  assert.equal(await closed,1000)
  assert.deepEqual(events,[delta,done])
  stream.destroy()
})
