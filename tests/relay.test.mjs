import {listenForFetch} from './loopback.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import http from 'node:http'
import {Readable} from 'node:stream'
import {gzipSync,zstdCompressSync} from 'node:zlib'
import {createRelay} from '../src/relay.mjs'
import {Quota,limitError,monitor} from '../src/quota.mjs'
import {observeFrames,parseProviders,relayBody} from '../src/protocol.mjs'

const prefix='/0123456789abcdef0123456789abcdef/codex'
const chat={'authorization':'Bearer chatgpt-private','chatgpt-account-id':'alice',
  cookie:'x=session-private','content-type':'application/json','x-codex-turn-metadata':'private',
  'thread-id':'private','originator':'Codex Desktop'}
const input=[
  {type:'additional_tools',role:'developer',tools:[{type:'namespace',name:'functions',tools:[]}]},
  {type:'message',role:'user',content:[{type:'input_text',text:'earlier'}],
    internal_chat_message_metadata_passthrough:{hidden:'private'}},
  {type:'function_call',call_id:'tool1',name:'test',arguments:'{}'},
  {type:'function_call_output',call_id:'tool1',output:'result'},
  {type:'message',role:'user',content:[{type:'input_text',text:'continue'}]}
]
const prompt={input,model:'gpt-6.3-astra',stream:true,store:true,client_metadata:{identity:'private'},
  prompt_cache_key:'private',metadata:{id:'private'},reasoning:{effort:'max'}}
const sites=parseProviders([
  {id:'north',baseUrl:'https://a.test/v1',key:'a-key'},
  {id:'orbit',baseUrl:'https://b.test/v1/',key:''},
  {id:'studio',baseUrl:'https://c.test/v1',key:'c-key'}])
const hosts=['chatgpt.com','a.test','c.test']
const response=(status, data, sse=false)=>({status,
  headers:{'content-type':sse?'text/event-stream':'application/json','x-codex-primary-used-percent':'100',
    'set-cookie':'problem=1','x-codex-turn-state':'server-private'},
  stream:Readable.from((Array.isArray(data)?data:[JSON.stringify(data)]).map(x=>Buffer.from(x)))})
const frame=(type,other={})=>'event: '+type+'\r\ndata: '+JSON.stringify({type,...other})+'\r\n\r\n'
const success=()=>response(200,[frame('response.created'),frame('response.output_text.delta',{delta:'你好'}),frame('response.completed')],true)
const noQuota=()=>response(429,{error:{type:'usage_limit_reached',resets_at:Math.floor(Date.now()/1000)+600}})
const rate=(a,b,allow=false,accountId='alice',now=Math.floor(Date.now()/1000))=>({
  accountId,ordinaryUsageAllowed:allow,rateLimits:{limitId:'codex',
    primary:{usedPercent:a,windowDurationMins:300,resetsAt:now+200},
    secondary:{usedPercent:b,windowDurationMins:10080,resetsAt:now+900}}})

async function setup(t, fn=success, authorize=async()=>true, extra={}) {
  const calls=[], events=[]
  const config={mode:'auto',providers:sites}
  const quota=new Quota()
  const server=createRelay({prefix,quota,settings:()=>config,authorize,...extra,report:(...e)=>events.push(e),
    send:async req=>{calls.push(req);return fn(req,calls.length)}})
  await listenForFetch(server)
  const address='http://127.0.0.1:'+server.address().port
  t.after(()=>{server.close();server.closeAllConnections()})
  const request=(path='/responses',body=prompt,extra={})=>fetch(address+prefix+path,
    {method:'POST',headers:{...chat,...extra}, body:Buffer.isBuffer(body)?body:JSON.stringify(body)})
  const targets=()=>calls.map(r=>new URL(r.url).hostname)
  const models=(extra={},query='?client_version=fixture')=>fetch(address+prefix+'/models'+query,{headers:{...chat,...extra}})
  return {events,config,quota,calls,request,targets,address,models,server}
}

const upstreamModels={models:[{slug:prompt.model,display_name:'Default',priority:1,visibility:'list',
  supported_reasoning_levels:[{effort:'medium'}],tool_mode:'code_mode_only',experimental_supported_tools:['clock'],
  upgrade:{model:'new'}},{slug:'hidden',priority:2,visibility:'hide'}],
  extension:'kept'}
const manual='org/coder-v2:free'
const modelSites=()=>sites.map((p,i)=>({...p,models:i===2?[prompt.model,manual]:[prompt.model]}))
const withList=send=>req=>req.method==='GET'?response(200,upstreamModels):send(req)

test('subscription picker bypasses reserve and fixed mode without exposing the turn to a paid site',async t=>{
  const r=await setup(t,withList(noQuota),()=>assert.fail('paid route'))
  r.config.officialModels=[prompt.model,manual]
  r.config.providers=modelSites()
  r.quota.configure()
  const {models}=await (await r.models()).json()
  const {slug}=models[2]
  assert.equal(models[2].display_name,'官方 · '+prompt.model)
  assert.equal(models[3].display_name,'官方 · '+manual)
  assert.notEqual(slug,models[4].slug)
  for(const field of ['supported_reasoning_levels','tool_mode','experimental_supported_tools'])
    assert.deepEqual(models[2][field],upstreamModels.models[0][field])
  const metadata={'x-codex-turn-metadata':JSON.stringify({model:slug,turn_id:'test'})}
  const body={...prompt,model:slug,account_id:'alice',identity:'native',client_metadata:metadata}
  const raw=zstdCompressSync(JSON.stringify(body))
  for(const mode of ['auto','north','official']) {
    r.config.mode=mode
    if(mode==='auto')assert.equal(r.quota.canRoute('alice',prompt.model),false)
    else r.quota.update(rate(100,100))
    for(const path of ['/responses','/responses/compact']) {
      const result=await r.request(path,raw,{...metadata,'content-encoding':'zstd','x-codex-routing-hint':'model='+slug})
      assert.equal(result.status,429)
      assert.equal((await result.json()).error.type,'usage_limit_reached')
      const req=r.calls.at(-1)
      assert.equal(req.url,'https://chatgpt.com/backend-api/codex'+path)
      for(const name of ['authorization','chatgpt-account-id','cookie'])assert.equal(req.headers[name],chat[name])
      assert.equal(req.headers['content-encoding'],undefined)
      assert.equal(req.headers['content-length'],undefined)
      assert.equal(req.headers['x-codex-routing-hint'],'model='+prompt.model)
      const turn=JSON.stringify({model:prompt.model,turn_id:'test'})
      assert.equal(req.headers['x-codex-turn-metadata'],turn)
      assert.deepEqual(JSON.parse(req.body),{...body,model:prompt.model,client_metadata:{'x-codex-turn-metadata':turn}})
      assert.equal(r.config.mode,mode)
    }
  }
  assert.equal(r.calls.length,7)
})

test('a manually added official-only model works without sites and is revoked immediately on removal',async t=>{
  const r=await setup(t,withList(success))
  r.config.providers=[]
  r.config.officialModels=[manual]
  const {slug}=(await (await r.models()).json()).models.at(-1)
  const request=()=>r.request('/responses',{...prompt,model:slug})
  assert.equal((await request()).status,200)
  assert.equal(JSON.parse(r.calls.at(-1).body).model,manual)
  assert.equal(r.calls.at(-1).allowed(),true)
  r.config.officialModels=[]
  assert.equal(r.calls.at(-1).allowed(),false)
  assert.equal((await request()).status,400)
  assert.deepEqual(r.targets(),['chatgpt.com','chatgpt.com'])
})

test('subscription quota readings affect the next automatic turn but never reroute the explicit selection',async t=>{
  const r=await setup(t,withList(()=>{
    const res=success()
    res.headers['x-codex-primary-window-minutes']='300'
    res.headers['x-codex-primary-used-percent']='96'
    return res
  }))
  r.config.officialModels=[prompt.model]
  r.quota.configure()
  r.quota.update(rate(94,55,true))
  const model=(await (await r.models()).json()).models.at(-1).slug
  await r.request('/responses',{...prompt,model})
  await r.request()
  await r.request('/responses',{...prompt,model})
  await r.request()
  assert.deepEqual(r.targets(),['chatgpt.com','chatgpt.com','a.test','chatgpt.com','a.test'])
})

test('compressed official catalog keeps native rows first, scopes aliases by endpoint and refreshes on changes',async t=>{
  const bytes=zstdCompressSync(JSON.stringify(upstreamModels))
  const r=await setup(t,req=>req.method==='GET'?{status:200,stream:Readable.from([bytes]),headers:{
    'content-type':'application/json','content-encoding':'zstd','content-length':String(bytes.length),etag:'"native"'}}:success())
  r.config.providers=modelSites()
  const reply=await r.models({'if-none-match':'"native"'})
  const {models,extension}=await reply.json()
  assert.equal(extension,'kept')
  assert.equal(reply.headers.get('content-encoding'),null)
  assert.notEqual(reply.headers.get('etag'),'"native"')
  assert.equal(r.calls[0].headers['if-none-match'],undefined)
  assert.match(r.calls[0].url,/codex\/models\?client_version=fixture$/)
  assert.deepEqual(models.slice(0,2),upstreamModels.models)
  assert.deepEqual(models.slice(2).map(m=>m.display_name),['north · '+prompt.model,'studio · '+prompt.model,'studio · '+manual])
  assert.equal(new Set(models.map(m=>m.slug)).size,5)
  assert.ok(models.slice(2).every(m=>m.priority>2 && m.visibility==='list' && m.upgrade===null))
  assert.deepEqual(models[2].supported_reasoning_levels,upstreamModels.models[0].supported_reasoning_levels)
  assert.doesNotMatch(JSON.stringify(models),/a-key|c-key|\.test|orbit/)
  r.config.providers=[{...r.config.providers[2],key:'rotated'},r.config.providers[0]]
  const again=await r.models()
  assert.notEqual(again.headers.get('etag'),reply.headers.get('etag'))
  assert.deepEqual((await again.json()).models.slice(2),[models[3],models[4],models[2]].map((m,i)=>({...m,priority:i+3})))
  r.config.providers=[{...r.config.providers[0],baseUrl:'https://replacement.test/v1'}]
  assert.notEqual((await (await r.models()).json()).models[2].slug,models[3].slug)
  r.config.mode='official'
  r.config.providers=[]
  assert.ok((await r.request()).headers.get('x-models-etag'))
  assert.deepEqual(await (await r.models()).json(),upstreamModels)
  assert.equal((await r.request()).headers.get('x-models-etag'),'"native"')
  const count=r.calls.length
  assert.equal((await r.request('/responses',{...prompt,model:models[2].slug})).status,400)
  assert.equal(r.calls.length,count)
})

test('app-servers share a versioned catalog and ETag without sharing permission to route turns',async t=>{
  const r=await setup(t,req=>{
    const reply=req.method==='GET'?response(200,upstreamModels):success()
    reply.headers[req.method==='GET'?'etag':'x-models-etag']='"native"'
    return reply
  })
  r.config.providers=modelSites()
  r.config.mode='studio'
  const desktop=await r.models(),etag=desktop.headers.get('etag')
  const list=await desktop.json(),model=list.models[2].slug
  for(const originator of ['codex_cli_rs','codex_vscode','codex-im','other-app']) {
    const client={originator}
    const res=await r.models(client,'?client_version=0.180.0')
    assert.equal(res.headers.get('etag'),etag)
    assert.deepEqual(await res.json(),list)
    assert.deepEqual(await (await r.models(client)).json(),upstreamModels)
    const ordinary=await r.request('/responses',prompt,client)
    assert.equal(ordinary.headers.get('x-models-etag'),etag)
    const count=r.calls.length
    for(const [path,label] of [['/responses',{'x-codex-routing-hint':'model='+model}],
      ['/responses/compact',{'x-codex-turn-metadata':JSON.stringify({model})}]])
      assert.equal((await r.request(path,{...prompt,model},{...client,...label})).status,400)
    assert.equal(r.calls.length,count)
  }
  assert.ok(r.targets().every(host=>host===hosts[0]))
  r.config.codexIm=true
  assert.equal((await (await r.models({originator:'codex-im'},'')).json()).models.length,5)
  assert.equal((await r.request('/responses',{...prompt,model},{originator:'codex-im'})).headers.get('x-models-etag'),etag)
  assert.equal(r.targets().at(-1),'a.test')
})

test('paid and untagged official turns use their own catalog across clients, accounts and edits',async t=>{
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  let native
  const r=await setup(t,req=>{
    const listing=req.method==='GET'
    const reply=listing?response(200,upstreamModels):success()
    if(listing)reply.headers.etag=JSON.stringify([req.headers['chatgpt-account-id'],req.headers.originator])
    else if(native)reply.headers['x-models-etag']=native
    return reply
  })
  r.config.providers=modelSites()
  const list=async client=>(await r.models(client,'?client_version=0.180.0')).headers.get('etag')
  const hint=async client=>(await r.request('/responses',prompt,client)).headers.get('x-models-etag')
  const other={'chatgpt-account-id':'bob'},cli={originator:'codex_cli_rs'}
  const desktop=await list(),second=await list(other),prefetch=await list(cli)
  assert.equal(new Set([desktop,second,prefetch]).size,3)
  for(const mode of ['north','official']) {
    r.config.mode=mode
    assert.equal(await hint(),desktop)
    assert.equal(await hint(other),second)
  }
  native='"updated"'
  assert.notEqual(await hint(),desktop,'an official update takes precedence')
  r.config.mode='north'
  assert.equal(await hint(),desktop,'ignore provider-specific tags')
  now+=120_000
  assert.equal(await hint(),null,'do not keep renewing the client cache on paid turns')
  r.config.mode='official'
  assert.ok(await hint(),'real upstream changes still reach the client')
  r.config.mode='north'
  r.config.providers=[r.config.providers[0]]
  const next=await list(cli)
  assert.notEqual(next,prefetch)
  assert.equal(await hint(),next,'Desktop may prefetch as codex_cli_rs before initialize')
  assert.notEqual(await hint(other),next,'do not reuse another account’s prefetch')
})

test('last removal is confirmed per client only by a usable native catalog',async t=>{
  let data=upstreamModels,etag
  const r=await setup(t,req=>{
    if(req.method!=='GET')return success()
    const reply=response(200,data)
    if(etag)reply.headers.etag=etag
    return reply
  })
  r.config.mode='official'
  r.config.officialModels=[prompt.model]
  const hint=async client=>(await r.request('/responses',prompt,client)).headers.get('x-models-etag')
  const other={'chatgpt-account-id':'bob'},conditional={'if-none-match':'"old"'}
  await r.models()
  r.config.officialModels=[]
  await r.models({originator:'codex_cli_rs'},'?client_version=0.180.0')
  assert.equal(await hint(),'"relay-empty"')
  data={models:[]}
  await r.models(conditional)
  assert.equal(r.calls.at(-1).headers['if-none-match'],undefined)
  assert.equal(await hint(),'"relay-empty"')
  data=upstreamModels
  await r.models()
  assert.equal(await hint(),null)
  assert.equal(await hint(other),'"relay-empty"')
  etag='"updated"'
  await r.models(conditional)
  assert.equal(r.calls.at(-1).headers['if-none-match'],'"old"')
  assert.equal(await hint(),etag,'native refetch replaces the previous tag')
  etag=undefined
  await r.models(other)
  assert.equal(await hint(other),null)
})

test('a slow native list cannot overwrite a newer picker after adding the first model',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers()
  const r=await setup(t,async (_req,n)=>{
    if(n===1){started.resolve();await release.promise}
    return response(200,upstreamModels)
  })
  const pending=r.models()
  await started.promise
  r.config.officialModels=[prompt.model]
  const current=await (await r.models()).json()
  release.resolve()
  assert.equal(current.models.length,upstreamModels.models.length+1)
  assert.deepEqual(await (await pending).json(),current)
})

test('missing identity, failed and malformed catalogs never get a paid default',async t=>{
  let answer=()=>response(200,upstreamModels)
  const r=await setup(t,()=>answer())
  r.config.providers=modelSites()
  for(const headers of [{originator:''},{'chatgpt-account-id':''},{authorization:''},{authorization:'Basic test'}])
    assert.deepEqual(await (await r.models(headers,'?client_version=0.180.0')).json(),upstreamModels)
  for(const [status,value] of [[401,upstreamModels],[200,{models:[]}],[200,{data:[]}],[200,null]]) {
    answer=()=>response(status,value)
    const res=await r.models()
    assert.equal(res.status,status)
    assert.deepEqual(await res.json(),value)
  }
})

test('explicit model overrides each mode for this turn only, rewrites routing fields and preserves opaque content',async t=>{
  const r=await setup(t,withList(success))
  r.quota.configure()
  r.config.providers=modelSites()
  const {slug}=(await (await r.models()).json()).models.at(-1)
  const metadata={'x-codex-turn-metadata':JSON.stringify({model:slug,thread_id:'thread',label:slug})}
  const payload={model:slug,input:slug,previous_response_id:'remote',client_metadata:metadata,metadata:{model:slug},
    account_id:'private',tools:[{description:slug}]}
  for(const mode of ['auto','official','north']) {
    r.config.mode=mode
    for(const path of ['/responses','/responses/compact']) {
      const result=await r.request(path,zstdCompressSync(JSON.stringify(payload)),{...metadata,
        'content-encoding':'zstd','x-codex-routing-hint':'model='+slug})
      assert.equal(result.status,200)
      const req=r.calls.at(-1)
      assert.equal(req.url,'https://c.test/v1'+path)
      assert.equal(req.headers.authorization,'Bearer c-key')
      assert.equal(req.headers['chatgpt-account-id'],undefined)
      assert.equal(req.headers['x-codex-routing-hint'],'model='+manual)
      const expected={model:manual,thread_id:'thread',label:slug}
      assert.deepEqual(JSON.parse(req.headers['x-codex-turn-metadata']),expected)
      const {account_id,...rest}=payload
      assert.deepEqual(JSON.parse(req.body),{...rest,model:manual,client_metadata:{'x-codex-turn-metadata':JSON.stringify(expected)}})
    }
    assert.equal(r.config.mode,mode)
    r.quota.update(rate(10,20,true))
    await r.request('/responses',{...prompt,input:slug},metadata)
    assert.equal(r.targets().at(-1),mode==='north'?'a.test':'chatgpt.com')
    r.quota.update(rate(98,20))
    await r.request()
    assert.equal(r.targets().at(-1),mode==='official'?'chatgpt.com':'a.test')
  }
})

test('no alias failover, unverified spend, stale binding or reassignment during verification',async t=>{
  let verify=()=>true
  const r=await setup(t,withList(()=>response(401,{})),()=>verify())
  r.config.providers=modelSites()
  const {slug}=(await (await r.models()).json()).models.at(-1)
  const request=()=>r.request('/responses',{...prompt,model:slug})
  r.quota.update(rate(100,100))
  assert.equal((await request()).status,403)
  assert.deepEqual(r.targets(),['chatgpt.com','c.test'])
  verify=()=>false
  assert.equal((await request()).status,400)
  for(const edit of [{models:[]},{key:''},{baseUrl:'https://moved.test'},{key:'rotated'}]) {
    r.config.providers=modelSites()
    verify=()=>{
      r.config.providers=[...r.config.providers.slice(0,2),{...r.config.providers[2],...edit}]
      return true
    }
    assert.equal((await request()).status,503)
    if(edit.key!=='rotated')assert.equal((await request()).status,400)
  }
  assert.equal(r.calls.length,2)
})

test('a concurrent catalog refresh cannot switch an in-flight alias upload to a new credential',async t=>{
  const r=await setup(t,withList(success))
  r.config.providers=modelSites()
  const {slug}=(await (await r.models()).json()).models.at(-1)
  const received=once(r.server,'request')
  const req=http.request(r.address+prefix+'/responses',{method:'POST',headers:chat})
  const response=once(req,'response')
  req.write('{"model":"'+slug+'",')
  await received
  r.config.providers=[{...r.config.providers[2],key:'new-key'}]
  await (await r.models()).json()
  req.end('"input":"pending"}')
  const [reply]=await response
  reply.resume()
  assert.equal(reply.statusCode,503)
  assert.deepEqual(r.targets(),['chatgpt.com','chatgpt.com'])
})

test('non-ASCII model IDs survive JSON metadata without producing invalid HTTP headers',async t=>{
  const r=await setup(t,withList(success))
  const model='[专线]org/code-v2'
  r.config.providers=parseProviders([{...sites[0],models:[model]}])
  const {slug}=(await (await r.models()).json()).models.at(-1)
  const meta={'x-codex-turn-metadata':JSON.stringify({model:slug}),'x-codex-routing-hint':'model='+slug}
  const result=await r.request('/responses',{model:slug,input:slug},meta)
  assert.equal(result.status,200)
  const req=r.calls.at(-1)
  assert.deepEqual(JSON.parse(req.body),{model,input:slug})
  assert.equal(req.headers['x-codex-routing-hint'],undefined)
  assert.doesNotMatch(req.headers['x-codex-turn-metadata'],/[^\x20-\x7e]/)
  assert.equal(JSON.parse(req.headers['x-codex-turn-metadata']).model,model)
})

test('automatic route preserves official zstd bodies, login and account data',async t=>{
  const r=await setup(t)
  const data=zstdCompressSync(JSON.stringify(prompt))
  const answer=await r.request('/responses',data,{'content-encoding':'zstd'})
  assert.deepEqual(r.targets(),[hosts[0]])
  assert.equal(r.calls[0].headers.authorization,chat.authorization)
  assert.deepEqual(r.calls[0].body,data)
  assert.equal(answer.headers.get('x-codex-turn-state'),'server-private')
  assert.match(await answer.text(),/你好/)
})

test('official-only, no-key, CLI and auxiliary traffic stream before upload or generation finishes',
  {timeout:6000},async t=>{
  for(const [mode,path,originator] of [['official','/responses','Codex Desktop'],
    ['auto','/responses','Codex Desktop'],['north','/responses','codex_cli_rs'],['north','/audio/speech','Codex Desktop']]) {
    const uploaded=Promise.withResolvers(), complete=Promise.withResolvers()
    t.after(()=>complete.resolve())
    const r=await setup(t,async req=>{
      assert.equal(req.headers['accept-encoding'],'gzip')
      const chunks=[]
      for await(const bytes of req.body){chunks.push(bytes);uploaded.resolve()}
      assert.equal(Buffer.concat(chunks).toString(),'firstlast')
      return {status:200,headers:{'content-type':'text/event-stream'},stream:Readable.from((async function*(){
        yield frame('response.created')
        await complete.promise
        yield frame('response.completed')
      })())}
    })
    r.config.mode=mode
    if(mode==='auto')r.config.providers=[]
    const req=http.request(r.address+prefix+path,{method:'POST',headers:{...chat,originator,'accept-encoding':'gzip'}})
    const reply=once(req,'response')
    req.write('first')
    await uploaded.promise
    req.end('last')
    const [res]=await reply
    const it=res[Symbol.asyncIterator]()
    const first=await it.next()
    assert.equal(first.value.toString(),frame('response.created'))
    complete.resolve()
    assert.equal((await it.next()).value.toString(),frame('response.completed'))
    assert.ok((await it.next()).done)
    assert.deepEqual(r.targets(),['chatgpt.com'])
  }
})

test('paid payload never supplies its own instructions or replaces explicit inference settings',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  const params={parallel_tool_calls:false,temperature:0,top_p:0.9,top_logprobs:3,max_tool_calls:5,
    tool_choice:'auto',max_output_tokens:220,reasoning:{effort:'medium'},text:{verbosity:'low'},
    service_tier:'priority',stream_options:{include_usage:true},future_inference_option:{enabled:true}}
  await r.request('/responses',{...prompt,...params})
  const actual=JSON.parse(r.calls[0].body)
  assert.ok(!Object.hasOwn(actual,'instructions'))
  assert.deepEqual(actual.metadata,prompt.metadata)
  assert.deepEqual(actual.client_metadata,prompt.client_metadata)
  assert.equal(actual.store,prompt.store)
  for(const [k,v] of Object.entries(params))assert.deepEqual(actual[k],v)
  await r.request('/responses',{...prompt,instructions:''})
  assert.equal(JSON.parse(r.calls[1].body).instructions,'')
})

test('compressed replies preserve exact bytes, retry hints and request IDs on both routes',async t=>{
  for(const mode of ['auto','north'])for(const status of [200,429]){
    const bytes=gzipSync(status===200?frame('response.completed'):JSON.stringify({error:{code:'rate_limit_exceeded'}}))
    const r=await setup(t,()=>({status,stream:Readable.from([bytes]),headers:{
      'content-type':status===200?'text/event-stream':'application/json','content-encoding':'gzip',
      'content-length':bytes.length,'retry-after':'12','x-request-id':'req-test','set-cookie':'forbidden'}}))
    r.config.mode=mode
    const req=http.request(r.address+prefix+'/responses',{method:'POST',headers:chat})
    const reply=once(req,'response')
    req.end(JSON.stringify(prompt))
    const [res]=await reply
    assert.equal(res.statusCode,status)
    for(const [key,value] of Object.entries({'retry-after':'12','x-request-id':'req-test','content-encoding':'gzip',
      'content-length':String(bytes.length),'set-cookie':undefined}))assert.equal(res.headers[key],value)
    const chunks=[]
    for await(const b of res)chunks.push(b)
    assert.deepEqual(Buffer.concat(chunks),bytes)
    assert.deepEqual(r.targets(),[mode==='auto'?'chatgpt.com':'a.test'])
  }
})

test('compressed official SSE preserves the wire bytes and updates the next route',async t=>{
  const data=frame('response.created')+frame('response.output_text.delta',{delta:'first'})+
    frame('codex.rate_limits',{rate_limits:{primary:{window_minutes:300,used_percent:96,reset_after_seconds:200}}})
  for(const [encoding,compress] of [['gzip',gzipSync],['zstd',zstdCompressSync]]) {
    const bytes=compress(data)
    const r=await setup(t,(_,n)=>n===1?{status:200,headers:{
      'content-type':'text/event-stream','content-encoding':encoding},
      stream:Readable.from([bytes.subarray(0,8),bytes.subarray(8)])}:success())
    r.quota.configure()
    r.quota.update(rate(94,40,true))
    const req=http.request(r.address+prefix+'/responses',{method:'POST',headers:chat})
    const reply=once(req,'response')
    req.end(JSON.stringify(prompt))
    const [res]=await reply,chunks=[]
    for await(const chunk of res)chunks.push(chunk)
    assert.equal(res.headers['content-encoding'],encoding)
    assert.deepEqual(Buffer.concat(chunks),bytes)
    await (await r.request()).text()
    assert.deepEqual(r.targets(),['chatgpt.com','a.test'],encoding)
  }
})

test('a compressed official refusal switches only before any output',async t=>{
  const failed=frame('response.failed',{response:{error:{code:'usage_limit_reached'}}})
  for(const before of ['',frame('response.output_text.delta',{delta:'first'})]) {
    const bytes=gzipSync(before+failed)
    const r=await setup(t,(_,n)=>n===1?{status:200,headers:{
      'content-type':'text/event-stream','content-encoding':'gzip'},stream:Readable.from([bytes])}:success())
    const reply=await (await r.request()).text()
    assert.equal(reply.includes('response.failed'),!!before)
    assert.deepEqual(r.targets(),before?['chatgpt.com']:['chatgpt.com','a.test'])
  }
})

test('unreadable compression leaves the original stream available to the client',{timeout:2000},async()=>{
  const chunks=[Buffer.from('malformed'),Buffer.from(' reply')]
  for(const encoding of ['gzip','zstd','br','deflate','unknown']) {
    const events=[]
    const result=await Array.fromAsync(observeFrames(Readable.from(chunks),e=>events.push(e),encoding))
    assert.deepEqual(result,chunks)
    assert.ok(!events.some(Boolean))
  }
})

test('ordinary HTTP statuses and empty or malformed successes are passed through without a gateway retry',async t=>{
  for(const make of [
    ...[408,409,500,502,503,504].map(code=>()=>response(code,{error:{message:'unknown outcome'}})),
    ()=>response(200,{output:[{}]}),()=>response(204,{}),()=>response(200,['data: [DONE]\n\n'],true),
    ()=>response(200,{output:[{}],error:{code:'model_not_found'}}),
    ()=>response(200,{error:{code:'server_error'}})
  ]) {
    const r=await setup(t,make)
    r.quota.update(rate(100,20))
    const reply=await r.request()
    assert.equal(reply.status,make().status)
    assert.doesNotMatch(await reply.text(),/CodexRelay/)
    assert.deepEqual(r.targets(),['a.test'])
  }
})

test('validation errors stay local to one site and explicit refusals allow a new one',async t=>{
  for(const code of [400,401,402,403,404,413,422,429]) {
    const r=await setup(t,(_req,n)=>n===1?response(code,{error:{message:'invalid field'}}):success())
    r.quota.update(rate(100,20))
    await r.request()
    assert.deepEqual(r.targets(),code===401?['a.test','c.test']:['a.test'])
  }
})

test('only explicit provider exhaustion can advance a 429 to another site',async t=>{
  for(const [error,advance] of [[{type:'insufficient_quota'},true],[{code:'usage_limit_reached'},true],
    [{type:'rate_limit_exceeded'},false],[{type:'insufficient_quota',code:'rate_limit_exceeded'},false]]) {
    const r=await setup(t,(_req,n)=>n===1?response(429,{error}):success())
    r.quota.update(rate(100,20))
    assert.equal((await r.request()).status,advance?200:429)
    assert.deepEqual(r.targets(),advance?['a.test','c.test']:['a.test'])
  }
})

test('site authentication or oversized errors keep retry hints without leaking the error body',async t=>{
  for(const [code,payload,expected] of [[401,'invalid',403],[429,'a-key',429],[503,'x'.repeat(70000),503]]) {
    const r=await setup(t,()=>{
      const reply=response(code,{error:{message:payload}})
      reply.headers['retry-after']='3'
      reply.headers['retry-after-ms']='2500'
      return reply
    })
    r.config.mode='north'
    const res=await r.request()
    assert.equal(res.status,expected)
    assert.equal(res.headers.get('retry-after'),'3')
    assert.equal(res.headers.get('retry-after-ms'),'2500')
    assert.ok(!(await res.text()).includes(payload))
    assert.deepEqual(r.targets(),['a.test'])
  }
})

test('partial or billable results never negotiate a different cache field or provider',async t=>{
  const cacheError={param:'prompt_cache_key',code:'unsupported_parameter'}
  const quotaError={code:'usage_limit_reached'}
  for(const [status,payload,from] of [
    [400,{error:cacheError,usage:{total_tokens:4}},'a.test'],
    [400,{error:cacheError,usage:{input_tokens:4}},'a.test'],
    [400,{error:cacheError,usage:{input_tokens_details:{cache_write_tokens:2048}}},'a.test'],
    [422,{error:cacheError,usage:{input_tokens_details:{cached_tokens:1024}}},'a.test'],
    [422,{error:cacheError,response:{usage:{output_tokens:1}}},'a.test'],
    [429,{error:quotaError,usage:{total_tokens:4}},'chatgpt.com'],
    [429,{error:quotaError,usage:{input_tokens_details:{cached_tokens:1024}}},'chatgpt.com'],
    [429,{error:quotaError,usage:{input_tokens_details:{cache_write_tokens:2048}}},'a.test'],
    [429,{error:quotaError,usage:{prompt_tokens_details:{cached_tokens:1024}}},'a.test'],
    [429,{error:quotaError,usage:{cached_input_tokens:512}},'a.test'],
    [429,{error:quotaError,usage:{cache_write_input_tokens:512}},'a.test'],
    [429,{error:quotaError,usage:{cache_read_input_tokens:1024}},'a.test'],
    [429,{error:quotaError,usage:{cache_creation_input_tokens:512}},'a.test'],
    [429,{response:{error:quotaError,output:[{type:'function_call'}]}},'chatgpt.com'],
    [429,{response:{error:quotaError,usage:{total_tokens:4}}},'a.test'],
    [429,{error:quotaError,usage:{prompt_tokens:4}},'a.test'],
    [429,{error:quotaError,usage:{completion_tokens:1}},'a.test']
  ]) {
    const r=await setup(t,()=>response(status,payload))
    if(from==='a.test')r.quota.update(rate(100,30))
    await r.request()
    assert.deepEqual(r.targets(),[from])
  }
})

test('an SSE failure with output or billed tokens is forwarded without replay',async t=>{
  for(const [from,details] of [
    ['chatgpt.com',{usage:{input_tokens:3}}],
    ['chatgpt.com',{usage:{input_tokens_details:{cached_tokens:128}}}],
    ['chatgpt.com',{output:[{type:'function_call'}]}],
    ['a.test',{usage:{total_tokens:3}}],
    ['a.test',{item:{type:'function_call',name:'test'}}],
    ['a.test',{response:{usage:{output_tokens:2}}}]
  ]) {
    const data=frame('error',{error:{code:'usage_limit_reached'},...details})
    const r=await setup(t,()=>response(200,[data],true))
    if(from==='a.test')r.quota.update(rate(100,30))
    assert.equal(await (await r.request()).text(),data)
    assert.deepEqual(r.targets(),[from])
  }
})

test('small official JSON refusals can switch, large replies remain byte-exact',async t=>{
  const payload=JSON.stringify({output:['你好'.repeat(30000)]})
  const r=await setup(t,(_req,n)=>{
    if(n===1)return response(200,[payload.slice(0,30000),payload.slice(30000)])
    if(n===2)return response(200,{error:{code:'usage_limit_reached'}})
    return success()
  })
  assert.equal(await (await r.request()).text(),payload)
  assert.match(await (await r.request()).text(),/response.completed/)
  assert.deepEqual(r.targets(),['chatgpt.com','chatgpt.com','a.test'])
})

test('a request cannot reuse its ChatGPT authorization as an independent key',async t=>{
  const r=await setup(t)
  r.config.providers=[{...sites[0],key:chat.authorization.slice(7)}]
  r.config.mode='north'
  assert.equal((await r.request()).status,400)
  assert.deepEqual(r.calls,[])
})

test('cancellation while waiting for authorization prevents every paid dispatch',{timeout:3000},async t=>{
  const entered=Promise.withResolvers(), release=Promise.withResolvers()
  const r=await setup(t,success,()=>{entered.resolve();return release.promise})
  r.config.mode='north'
  const request=http.request(r.address+prefix+'/responses',{method:'POST',headers:chat})
  request.on('error',()=>{})
  request.end(JSON.stringify(prompt))
  await entered.promise
  const closed=once(request,'close').catch(()=>{})
  request.destroy()
  await closed
  await new Promise(resolve=>setTimeout(resolve,30))
  release.resolve(true)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(r.calls,[])
})

test('both routes keep the genuine Codex user agent without copying private headers to independent sites',async t=>{
  const r=await setup(t)
  const headers={'user-agent':'Codex Desktop/0.180.0-alpha.5.1 (Windows 10.0.26300; x86_64) dumb (Codex; 26.1218.0)'}
  await r.request('/responses',prompt,headers)
  r.config.mode='north'
  await r.request('/responses',prompt,headers)
  assert.equal(r.calls[0].headers['user-agent'],headers['user-agent'])
  assert.equal(r.calls[0].headers.originator,chat.originator)
  assert.equal(r.calls[1].headers['user-agent'],headers['user-agent'])
  assert.equal(r.calls[1].headers.authorization,'Bearer a-key')
  assert.equal(r.calls[1].headers.cookie,undefined)
  assert.equal(r.calls[1].headers.originator,chat.originator)
  assert.equal(r.calls[1].headers['chatgpt-account-id'],undefined)
})

test('user agent text is preserved without guessing credentials from its format',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  for(const value of ['Codex Desktop/1 (alice)','Codex/1 (package@1.2.3)','Codex Desktop/1 (sk-layout)']) {
    await r.request('/responses',prompt,{'user-agent':value})
    assert.equal(r.calls.at(-1).headers['user-agent'],value)
  }
})

test('a stale local entry cannot silently redirect a native provider to subscription or paid upstreams',async t=>{
  const r=await setup(t)
  r.config.external=true
  for(const mode of ['official','auto','north']) {
    r.config.mode=mode
    const result=await r.request()
    assert.equal(result.status,400)
    assert.match(await result.text(),/disconnected/)
  }
  assert.equal(r.calls.length,0)
})

test('detaching during quota refresh or TLS setup prevents a new official request',async t=>{
  const r=await setup(t,success,undefined,{active:async()=>{r.config.external=true}})
  assert.match(await (await r.request()).text(),/disconnected/)
  assert.equal(r.calls.length,0)
  const s=await setup(t,req=>{
    s.config.external=true
    assert.equal(req.allowed(),false)
    throw Object.assign(new Error('change'),{code:'RELAY_ROUTE_CHANGED'})
  })
  assert.match(await (await s.request()).text(),/disconnected/)
  assert.equal(s.calls.length,1)
})

test('a changed mode or newly protected route stops official uploads before dispatch',async t=>{
  for(const [mode,edit] of [['official',c=>c.mode='north'],['auto',c=>c.strictReserve=true],
    ['auto',c=>c.providers=sites]]) {
    const r=await setup(t,req=>{
      assert.ok(req.allowed())
      edit(r.config)
      assert.equal(req.allowed(),false)
      throw Object.assign(new Error('changed'),{code:'RELAY_ROUTE_CHANGED'})
    })
    Object.assign(r.config,{mode,providers:[]})
    assert.equal((await r.request()).status,503)
    assert.deepEqual(r.targets(),[hosts[0]])
  }
})

test('a wrong account or missing site key never initiates payment',async t=>{
  const r=await setup(t, success, async account=>account==='alice')
  r.config.mode='studio'
  assert.equal((await r.request('/responses',prompt,{'chatgpt-account-id':'another'})).status,400)
  r.config.mode='orbit'
  assert.equal((await r.request()).status,400)
  assert.deepEqual(r.calls,[])
})

test('parallel clients cannot share quota state across accounts or change the destination of an in-flight request',async t=>{
  let ready,release
  const wait=new Promise(resolve=>{release=resolve})
  const sent=new Promise(resolve=>{ready=resolve})
  const r=await setup(t,async (_req,n)=>{
    if(n===1) {ready();await wait;return noQuota()}
    return success()
  })
  const underway=r.request()
  await sent
  r.config.mode='official'
  release()
  assert.equal((await underway).status,429)
  r.config.mode='auto'
  await Promise.all([r.request(),r.request('/responses',prompt,{'chatgpt-account-id':'other'})])
  assert.deepEqual(r.targets().sort(),['a.test','chatgpt.com','chatgpt.com'])
})

test('redirects never cause another submission or change the destination',async t=>{
  const r=await setup(t,()=>response(307,{location:'https://other.test'}))
  r.quota.update(rate(100,40))
  assert.equal((await r.request()).status,403)
  assert.deepEqual(r.targets(),['a.test'])
})

test('enabled independent middle provider is tried before the last one, same model retained',async t=>{
  const r=await setup(t,(_req,n)=>n===1?
    response(400,{error:{message:"The model 'gpt-6.3-astra' is not supported"}}):success())
  r.config.providers=sites.map(p=>p.id==='orbit'?{...p,key:'b-key'}:p)
  r.quota.update(rate(100,30))
  await r.request()
  assert.deepEqual(r.targets(),['a.test','b.test'])
  assert.equal(r.calls[1].headers.authorization,'Bearer b-key')
  assert.equal(JSON.parse(r.calls[1].body).model,'gpt-6.3-astra')
})

test('official 429 -> same Codex request on north -> next eligible site with its own authorization',async t=>{
  const r=await setup(t,(_req,n)=>n===1?noQuota():n===2?
    response(400,{error:{code:'model_not_found'}}):success())
  const answer=await r.request('/responses?account=private',zstdCompressSync(JSON.stringify(prompt)),{'content-encoding':'zstd'})
  assert.deepEqual(r.targets(),hosts)
  assert.strictEqual(r.calls[1].body,r.calls[2].body)
  assert.match(await answer.text(),/你好/)
  for (const [i,req] of r.calls.slice(1).entries()) {
    assert.equal(req.headers.authorization,'Bearer '+(i?'c':'a')+'-key')
    assert.doesNotMatch(req.url+JSON.stringify(req.headers)+req.body.toString(),/alice|chatgpt-private|cookie|chatgpt-account-id|internal_chat_message_metadata_passthrough/)
    assert.equal(req.headers['thread-id'],chat['thread-id'])
    assert.equal(req.headers['content-encoding'],undefined)
    assert.equal(req.headers['content-length'],undefined)
    const payload=JSON.parse(req.body)
    assert.equal(payload.model,prompt.model)
    assert.equal(payload.store,prompt.store)
    assert.equal(payload.prompt_cache_key,prompt.prompt_cache_key)
    assert.deepEqual(payload.input.map(x=>x.type),input.map(x=>x.type))
    assert.equal(payload.input[3].call_id,'tool1')
    assert.equal(payload.input[1].content[0].text,'earlier')
  }
  assert.equal(answer.headers.get('x-codex-turn-state'),'server-private')
  assert.equal(answer.headers.get('x-codex-primary-used-percent'),null)
  assert.equal(answer.headers.get('set-cookie'),null)
  assert.doesNotMatch(JSON.stringify(r.events),/private|key|alice|continue/)
})

test('server-confirmed five-hour or weekly exhaustion, account isolation and automatic recovery',async t=>{
  const r=await setup(t)
  r.quota.update(rate(100,20)); await r.request()
  r.quota.update(rate(2,100)); await r.request()
  await r.request('/responses',prompt,{'chatgpt-account-id':'bob'})
  r.quota.update(rate(1,5,true)); await r.request()
  r.quota.update(rate(100,1,true)); await r.request()
  r.quota.update(rate(100,1,null)); await r.request()
  assert.deepEqual(r.targets(),['a.test','a.test','chatgpt.com','chatgpt.com','chatgpt.com','chatgpt.com'])
})

test('proactive route protects either reserve without an official rejection and respects manual choices',async t=>{
  const r=await setup(t)
  r.quota.configure()
  for(const windows of [[94,97],[95,97],[20,98],[95,98],[1,99],[1,3]]) {
    r.quota.update(rate(...windows,true))
    await r.request()
  }
  r.quota.update(rate(95,99,true))
  r.config.mode='official';await r.request()
  r.config.mode='studio';await r.request()
  r.config.mode='auto';r.config.providers=[];await r.request()
  assert.deepEqual(r.targets(),['chatgpt.com','a.test','a.test','a.test','a.test','chatgpt.com',
    'chatgpt.com','c.test','chatgpt.com'])
})

test('after idle at 4%, slow or failed reads cannot silently switch back to official',async t=>{
  let now=1000,calls=0
  const q=new Quota(()=>now)
  q.configure()
  const low=()=>rate(96,15,true,'alice',now)
  const initial=low()
  initial.rateLimits.primary.resetsAt=now+4400
  q.update(initial)
  now+=960
  const pending=Promise.withResolvers()
  const watcher=monitor(q,'fixture',()=>{},async(_,identify)=>{
    calls++
    identify('alice')
    if(calls===1)return pending.promise
    if(calls===2)throw new Error('offline')
    return rate(2,16,true,'alice',now)
  },30)
  t.after(()=>watcher.close())
  const r=await setup(t,success,account=>watcher.verify(account),{
    quota:q,active:(account,prepare,model)=>prepare && watcher.prepare(account,model)})
  r.config.login='chatgpt'
  const first=await Promise.all([r.request(),r.request('/responses/compact')])
  assert.deepEqual(first.map(x=>x.status),[503,503])
  assert.equal(calls,1)
  assert.deepEqual(r.targets(),[])
  pending.resolve(low())
  await watcher.refresh()
  await r.request()
  assert.deepEqual(r.targets(),['a.test'])
  now+=181
  assert.equal((await r.request()).status,503)
  assert.equal((await r.request()).status,503)
  assert.equal(calls,2)
  assert.deepEqual(r.targets(),['a.test'])
  now+=2
  await r.request()
  assert.deepEqual(r.targets(),['a.test','chatgpt.com'])
})

test('the first automatic request waits for an actual usage reading, even after successful sign-in',async t=>{
  const q=new Quota()
  q.configure()
  q.identify('alice')
  const r=await setup(t,success,undefined,{quota:q})
  assert.equal((await r.request()).status,503)
  assert.equal(r.calls.length,0)
  q.update(rate(96,10,true))
  await r.request()
  r.config.mode='official'
  await r.request()
  assert.deepEqual(r.targets(),['a.test','chatgpt.com'])
})

test('a concurrent update reaching the reserve vetoes official dispatch at TLS time',async t=>{
  const r=await setup(t,(req,n)=>{
    if(n>1)return success()
    assert.ok(req.allowed())
    r.quota.update(rate(96,20,true))
    assert.equal(req.allowed(),false)
    throw Object.assign(new Error('changed'),{code:'RELAY_ROUTE_CHANGED'})
  })
  r.quota.configure()
  r.quota.update(rate(92,20,true))
  assert.equal((await r.request()).status,503)
  await r.request()
  assert.equal(r.targets().at(-1),'a.test')
})

test('expiry, stale status and out-of-order polling do not authorize paid inference',()=>{
  let now=1500
  const q=new Quota(()=>now)
  const rateAt=(a,b)=>rate(a,b,false,'alice',now)
  q.update(rateAt(100,100))
  now+=201
  assert.ok(q.blocked('alice'))
  now+=110
  assert.ok(!q.blocked('alice'))
  q.update(rateAt(100,20))
  now+=200
  assert.ok(!q.blocked('alice'))
  const v=q.version
  q.denied('alice',now+90)
  q.update(rateAt(2,4),v)
  assert.ok(q.blocked('alice'))
  now+=91
  assert.ok(!q.blocked('alice'))
  assert.equal(limitError({error:{type:'rate_limit_exceeded'}}),null)
})

test('manual switching takes effect without a new client, never falls through a pinned site',async t=>{
  const r=await setup(t,(_req,n)=>n===2?response(401,{error:{message:'private'}}):success())
  r.config.mode='studio';await r.request()
  const bad=await r.request()
  assert.equal(bad.status,403)
  assert.doesNotMatch(await bad.text(),/private/)
  r.quota.update(rate(100,20));r.config.mode='official';await r.request()
  r.config.mode='auto';await r.request()
  assert.deepEqual(r.targets(),['c.test','c.test','chatgpt.com','a.test'])
})

test('status, authentication, transient 429 and network errors never open paid fallback',async t=>{
  const r=await setup(t,(_req,n)=>{
    if (n===5) throw new Error('cannot connect')
    return response([0,401,429,503,403][n],{error:{code:'rate_limit_exceeded'}})
  })
  for(const expected of [401,429,503,403,502])assert.equal((await r.request()).status,expected)
  assert.deepEqual(r.targets(),Array(5).fill('chatgpt.com'))
})

test('SSE exhaustion split across chunks is replaced before the first output',async t=>{
  const fail=frame('response.failed',{response:{error:{code:'usage_limit_reached'}}})
  const r=await setup(t,(_req,n)=>n===1?response(200,[': hi\n\n',frame('response.created'),fail.slice(0,15),fail.slice(15)],true):success())
  const body=await (await r.request()).text()
  assert.deepEqual(r.targets(),hosts.slice(0,2))
  assert.doesNotMatch(body,/response.failed/)
  assert.equal(body.match(/event: response.created/g).length,1)
})

test('after first text or tool event, never replay any part of a failed stream',async t=>{
  const r=await setup(t,()=>response(200,[frame('response.output_item.added'),
    frame('error',{error:{code:'usage_limit_reached'}})],true))
  const body=await (await r.request()).text()
  assert.match(body,/usage_limit_reached/)
  assert.deepEqual(r.targets(),['chatgpt.com'])
})

const im={originator:'codex-im'}
test('Codex IM opt-in shares reserves, recovery, compaction and explicit mode selection',async t=>{
  const r=await setup(t)
  r.quota.configure()
  r.quota.update(rate(96,20,true))
  const ask=(path='/responses')=>r.request(path,prompt,im)
  await ask()
  r.config.codexIm=true
  await ask()
  await ask('/responses/compact')
  r.quota.update(rate(15,20,true))
  await ask()
  r.config.mode='studio'
  await ask()
  r.config.mode='official'
  await ask()
  r.config.codexIm=false
  r.config.mode='studio'
  await ask()
  assert.deepEqual(r.targets(),[hosts[0],hosts[1],hosts[1],hosts[0],hosts[2],hosts[0],hosts[0]])
  assert.equal(r.calls[2].url,'https://a.test/v1/responses/compact')
  assert.equal(r.calls[1].headers.originator,im.originator)
  assert.equal(r.calls[1].headers.authorization,'Bearer a-key')
  assert.equal(r.calls[1].headers['chatgpt-account-id'],undefined)
  assert.equal(r.calls[1].headers.cookie,undefined)
  assert.deepEqual(JSON.parse(r.calls[1].body).input[3],input[3])
})

test('Codex IM switches on official exhaustion and can continue to the next eligible backup',async t=>{
  const r=await setup(t,(_,n)=>n===1?noQuota():n===2?response(401,{}):success())
  r.config.codexIm=true
  const answer=await r.request('/responses',prompt,im)
  assert.match(await answer.text(),/你好/)
  assert.deepEqual(r.targets(),hosts)
})

test('Codex IM opt-in requires the exact client, account, auth and a model turn',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  r.config.codexIm=true
  for(const originator of ['codex-im-test','codex_im','Codex IM','codex_cli_rs','codex_vscode','codex-dot'])
    await r.request('/responses',prompt,{originator})
  for(const headers of [{'chatgpt-account-id':''},{authorization:''},{'x-codex-subagent':'auto_review'},
    {'x-codex-turn-metadata':JSON.stringify({thread_source:'title_generation'})}])
    await r.request('/responses',prompt,{...im,...headers})
  await r.request('/responses',{...prompt,client_metadata:{source:'dot'}},im)
  await r.request('/audio/speech',prompt,im)
  assert.ok(r.targets().every(h=>h===hosts[0]))
})

test('disabling Codex IM during account verification cancels paid dispatch',async t=>{
  const r=await setup(t,success,async()=>{r.config.codexIm=false;return true})
  r.config.codexIm=true
  r.config.mode='north'
  assert.equal((await r.request('/responses',prompt,im)).status,503)
  assert.deepEqual(r.calls,[])
})

test('other services, voice, Dots, and automated reviews stay official',async t=>{
  const r=await setup(t)
  r.config.mode='studio'
  for(const path of ['/models','/audio/speech','/audio/transcriptions','/realtime','/hosts','/dots','/responses/stats'])
    await r.request(path)
  for (const originator of ['dots','codex-dot','speech','voice','codex_guardian','codex_cli_rs','extension']) await r.request('/responses',prompt,{originator})
  await r.request('/responses',{...prompt,model:'codex-auto-review'})
  await r.request('/responses',prompt,{'x-codex-subagent':'auto_review'})
  await r.request('/responses',prompt,{'chatgpt-account-id':''})
  assert.ok(r.targets().every(h=>h==='chatgpt.com'))
})

test('title metadata, never transcript text, identifies auxiliary work across modes',async t=>{
  const r=await setup(t)
  r.quota.configure()
  r.quota.update(rate(96,20,true))
  const title=JSON.stringify({thread_source:'title_generation',request_kind:'turn'})
  for(const mode of ['north','auto','official']) {
    r.config.mode=mode
    await r.request('/responses',prompt,{'x-codex-turn-metadata':title})
    await r.request('/responses',prompt,{'x-codex-subagent':'thread-title'})
  }
  r.config.mode='north'
  for(const meta of [{'x-codex-turn-metadata':title},{source:'generate_title'},
    {request_kind:'thread_name'},{thread_source:'titleGeneration'}])
    await r.request('/responses',{...prompt,client_metadata:meta})
  assert.ok(r.calls.every(c=>c.headers.authorization===chat.authorization))
  assert.equal(r.events.length,0)
  await r.request('/responses',{...prompt,input:'Generate a title for voice and auto_review'},
    {'x-codex-turn-metadata':JSON.stringify({thread_source:'user',request_kind:'turn',auto_review_enabled:true})})
  assert.equal(r.targets().at(-1),'a.test')
  assert.equal(r.events.length,1)
})

test('auxiliary and unhandled clients with stale aliases can send native models only',async t=>{
  const r=await setup(t,withList(success))
  r.config.mode='studio'
  r.config.providers=modelSites()
  const {models}=await (await r.models()).json()
  const alias=models[2].slug,bytes=zstdCompressSync(JSON.stringify(prompt))
  for(const [originator,thread_source,model,hint] of [[chat.originator,'title_generation',alias,prompt.model],
    [chat.originator,'composer_predictions',prompt.model,alias],['codex_cli_rs','user',alias,alias],
    ['codex-im','user',alias,models[3].slug]]) {
    const headers={originator,'x-codex-turn-metadata':JSON.stringify({thread_source,model}),'x-codex-routing-hint':'model='+hint}
    const path=originator==='codex-im'?'/responses/compact':'/responses'
    const count=r.calls.length
    for(const body of [{...prompt,model:alias},{},Buffer.from('{')])
      assert.equal((await r.request(path,body,headers)).status,400)
    assert.equal(r.calls.length,count)
    const res=await r.request(path,bytes,{...headers,'content-encoding':'zstd'})
    assert.equal(res.status,200)
    const req=r.calls.at(-1)
    assert.equal(req.headers.authorization,chat.authorization)
    assert.equal(req.headers['content-encoding'],'zstd')
    assert.equal(req.headers['x-codex-routing-hint'],'model='+prompt.model)
    assert.deepEqual(JSON.parse(req.headers['x-codex-turn-metadata']),{thread_source,model:prompt.model})
    assert.deepEqual(req.body,bytes)
  }
  assert.deepEqual(r.targets(),Array(5).fill(hosts[0]))
})

test('composer predictions keep their original official identity and never fail over on 429',async t=>{
  const tag='composer_predictions'
  const metadata=JSON.stringify({thread_source:tag,request_kind:'turn'})
  const data=zstdCompressSync(JSON.stringify({...prompt,client_metadata:{'x-codex-turn-metadata':metadata}}))
  const r=await setup(t,async req=>{
    const chunks=[]
    for await(const chunk of req.body)chunks.push(chunk)
    assert.deepEqual(Buffer.concat(chunks),data)
    return noQuota()
  })
  r.quota.configure()
  for(const [mode,used] of [['north',96],['auto',96],['auto',20],['official',20]]) {
    r.config.mode=mode
    r.quota.update(rate(used,20,true))
    const res=await r.request('/responses',data,{'content-encoding':'zstd','x-codex-turn-metadata':metadata})
    assert.equal(res.status,429)
    assert.equal((await res.json()).error.type,'usage_limit_reached')
  }
  assert.deepEqual(r.targets(),Array(4).fill(hosts[0]))
  assert.ok(r.calls.every(c=>c.headers.authorization===chat.authorization &&
    c.headers['chatgpt-account-id']===chat['chatgpt-account-id'] && c.headers['x-codex-turn-metadata']===metadata))
  assert.deepEqual(r.events,[])
})

test('prediction metadata alone selects official even with pending quota, ordinary messages still use the pinned site',async t=>{
  const r=await setup(t)
  r.quota.configure()
  const tag='composer_predictions'
  for(const meta of [{'x-codex-turn-metadata':JSON.stringify({thread_source:tag})},
    {thread_source:tag},{turn_trigger:tag},{request_kind:tag}]) {
    const res=await r.request('/responses',{...prompt,client_metadata:meta})
    assert.equal(res.status,200)
  }
  assert.deepEqual(r.targets(),Array(4).fill(hosts[0]))
  assert.deepEqual(r.events,[])
  r.config.mode='north'
  await r.request('/responses',{...prompt,input:'Explain composer_predictions',client_metadata:{thread_source:'user'}})
  assert.equal(r.targets().at(-1),hosts[1])
})

test('unrecognized desktop inference cannot silently spend on a pinned or reserve-protected route',async t=>{
  const r=await setup(t)
  for(const [mode,strict] of [['north',false],['auto',true],['auto',false]]) {
    r.config.mode=mode
    r.config.strictReserve=strict
    for(const [body,headers] of [[{...prompt,model:'new-unknown'}],[Buffer.from('{')],[prompt,{'content-encoding':'unknown'}]]) {
      const res=await r.request('/responses',body,headers)
      assert.equal(res.status,400)
    }
  }
  assert.deepEqual(r.targets(),[])
})

test('temporary configuration errors leave signed-in CLI and voice traffic alone but freeze paid dispatch',async t=>{
  const r=await setup(t)
  Object.assign(r.config,{mode:'north',login:'chatgpt',unavailable:true})
  assert.equal((await r.request()).status,400)
  assert.equal((await r.request('/audio/speech',prompt,{'chatgpt-account-id':''})).status,400)
  assert.equal((await r.request('/responses',prompt,{originator:'codex_cli_rs'})).status,200)
  assert.equal((await r.request('/audio/speech')).status,200)
  r.config.login='unknown'
  assert.equal((await r.request('/audio/speech')).status,400)
  assert.deepEqual(r.targets(),['chatgpt.com','chatgpt.com'])
})

test('separate compaction endpoint retains the full ordered context',async t=>{
  const r=await setup(t,()=>response(200,{output:[{type:'compaction',encrypted_content:'opaque'}]}))
  r.config.mode='studio'
  await r.request('/responses/compact',{model:prompt.model,input})
  assert.equal(r.calls[0].url,'https://c.test/v1/responses/compact')
  assert.equal(JSON.parse(r.calls[0].body).input.length,input.length)
})

const mixedCalls=[
  {type:'custom_tool_call',id:'call_a',call_id:'call_a',name:'exec',input:'call_a'},
  {type:'custom_tool_call_output',id:'ctco_a',call_id:'call_a',output:'call_a'},
  {type:'function_call',id:'call_b',call_id:'call_b',arguments:'{"id":"call_b"}'},
  {type:'function_call_output',id:'fco_b',call_id:'call_b',output:'call_b'}
]
const trigger={type:'compaction_trigger'}
const encrypted={type:'reasoning',id:'rs_old',encrypted_content:'old',summary:[{type:'summary_text',text:'visible'}]}
const windowItem={type:'compaction',id:'cmp_prior',encrypted_content:'history'}
const invalid={error:{type:'invalid_request_error',code:'invalid_encrypted_content'}}

const missingReasoning=id=>({error:{type:'invalid_request_error',code:'item_not_found',
  message:"Item with id '"+id+"' not found. Items are not persisted when `store` is set to false."}})

test('stateless reasoning 404 keeps the readable summary, tool results, user and compacted window',async t=>{
  for(const mode of ['north','official'])for(const ciphertext of [undefined,'foreign']) {
    const r=await setup(t,(_req,n)=>n===1?response(404,missingReasoning('rs_old')):success())
    r.config.mode=mode
    const data={...prompt,store:false,input:[windowItem,{...encrypted,encrypted_content:ciphertext},...mixedCalls,input[4],trigger]}
    const result=await r.request('/responses',zstdCompressSync(JSON.stringify(data)),{'content-encoding':'zstd'})
    assert.equal(result.status,200)
    await result.text()
    assert.equal(r.calls.length,2)
    const [first,last]=r.calls
    assert.equal(last.url,first.url)
    const retry=JSON.parse(last.body)
    assert.equal(retry.store,false)
    assert.deepEqual(retry.input,[windowItem,{type:'reasoning',summary:encrypted.summary},
      {...mixedCalls[0],id:'ctc_a'},mixedCalls[1],{...mixedCalls[2],id:'fc_b'},mixedCalls[3],input[4],trigger])
  }
})

test('a second distinct rejection in a stateless history recovers a batch in bounded attempts',async t=>{
  const old=Array.from({length:157},(_,n)=>({...encrypted,id:'rs_'+n}))
  for(const code of [400,404]) {
    const r=await setup(t,req=>{
      const item=JSON.parse(req.body).input.find(i=>i.type==='reasoning' && i.id)
      if(!item)return success()
      return response(code,code===404?missingReasoning(item.id):
        {error:{...invalid.error,message:'The encrypted content for item '+item.id+' could not be verified.'}})
    })
    r.config.mode='official'
    const data={...prompt,store:false,input:[windowItem,...old,input[4]]}
    const result=await r.request('/responses',data)
    await result.text()
    assert.equal(result.status,200)
    assert.equal(r.calls.length,3)
    const last=JSON.parse(r.calls.at(-1).body).input
    assert.deepEqual(last,[windowItem,...old.map(()=>({type:'reasoning',summary:encrypted.summary})),input[4]])
    await (await r.request('/responses',data)).text()
    assert.equal(r.calls.length,4)
  }
})

test('account conflicts preserve HTTP status, diagnostics and upstream retry hints',async t=>{
  const message='The proven encrypted agent owner is currently unavailable. Preserve this task and context.'
  let conflict=message
  const r=await setup(t,()=>{
    const reply=response(409,{error:{message:conflict}})
    reply.headers['x-request-id']='trace-0123'
    reply.headers['retry-after']='2'
    return reply
  })
  r.quota.update(rate(100,100))
  const history=[{type:'compaction',encrypted_content:'window'},{type:'reasoning',id:'rs_1',encrypted_content:'reason'}]
  const submit=()=>r.request('/responses',{...prompt,input:history})
  const blocked=await submit()
  assert.equal(blocked.status,409)
  assert.equal(blocked.headers.get('retry-after'),'2')
  assert.equal(blocked.headers.get('x-request-id'),'trace-0123')
  assert.equal((await blocked.json()).error.message,message)
  assert.deepEqual(r.events.at(-1).slice(0,3),['north','owner',409])
  conflict='Another request is still running'
  const unrelated=await submit()
  assert.equal(unrelated.status,409)
  assert.equal((await unrelated.json()).error.message,conflict)
  assert.deepEqual(r.targets(),['a.test','a.test'])
  for(const req of r.calls)assert.deepEqual(JSON.parse(req.body).input,history)
})

test('only repeated owner unavailability extends the native retry window on that turn and site',async t=>{
  const message='The proven encrypted agent owner is currently unavailable.'
  const code='encrypted_agent_recovery_owner_unavailable'
  let event={error:{code,message}},hints={}
  const r=await setup(t,()=>{
    const reply=response(409,event)
    Object.assign(reply.headers,hints)
    return reply
  })
  r.config.mode='north'
  const send=async(turn='turn')=>{
    const reply=await r.request('/responses',prompt,{'x-codex-turn-metadata':JSON.stringify({turn_id:turn})})
    assert.equal(reply.status,409)
    assert.deepEqual(await reply.json(),event)
    return reply.headers.get('retry-after')
  }
  for(const reason of ['delivery_pending','route_changed','owner_conflict','wire_changed','store_unavailable']) {
    event={error:{message,code:'encrypted_agent_recovery_'+reason}}
    assert.equal(await send(),null)
  }
  event={error:{message,code},usage:{input_tokens:1}}
  assert.equal(await send(),null)
  event={error:{message,code}}
  hints={'retry-after':'17'}
  assert.equal(await send(),'17')
  hints={}
  assert.equal(await send(),null)
  assert.equal(await send(),'2')
  assert.equal(await send('other'),null)
  r.config.mode='studio'
  assert.equal(await send(),null)
  r.config.mode='north'
  for(const delay of ['8','30','60',null])assert.equal(await send(),delay)
  r.quota.now=()=>Math.floor(Date.now()/1000)+121
  assert.equal(await send(),null)
  assert.ok(r.calls.every(req=>JSON.parse(req.body).prompt_cache_key===prompt.prompt_cache_key))
})

test('missing remote items, unrelated 404s and billed errors never authorize a reasoning replay',async t=>{
  const missing=missingReasoning('rs_old')
  for(const [err,extra] of [[missingReasoning('rs_other'),{}],[missingReasoning('cmp_prior'),{}],
    [missing,{store:true}],[missing,{previous_response_id:'resp_old'}],[missing,{input:[{type:'item_reference',id:'rs_old'}]}],
    [{...missing,usage:{}},{}],[{...missing,output:[windowItem]},{}],[{error:{...missing.error,code:'permission_denied'}},{}]]) {
    const r=await setup(t,()=>response(404,err))
    if(extra.input || extra.previous_response_id)r.config.mode='north'
    r.quota.update(rate(100,20))
    const res=await r.request('/responses/compact',{...prompt,store:false,input:[windowItem,encrypted],...extra})
    assert.equal(res.status,404)
    assert.deepEqual(await res.json(),err)
    assert.deepEqual(r.targets(),['a.test'])
  }
})

test('a delegated picker model follows automatic rules only on compaction and can explicitly return',async t=>{
  const r=await setup(t,withList(req=>req.headers.forbid && req.headers.cookie?noQuota():success()))
  r.config.mode='official'
  r.config.providers=parseProviders([{...sites[0],excludeFromAuto:true,models:[prompt.model],compactTarget:'auto'},sites[2]])
  const {models}=await (await r.models()).json()
  const [delegated,direct]=models.slice(2)
  assert.match(delegated.display_name,/压缩后自动/)
  assert.match(direct.display_name,/仅本站/)
  assert.equal(direct.visibility,'hide')
  assert.deepEqual(delegated.experimental_supported_tools,upstreamModels.models[0].experimental_supported_tools)
  r.quota.configure()
  const submit=async(alias,items,extra={})=>{
    const meta=JSON.stringify({model:alias,thread_id:'fixture'})
    const reply=await r.request('/responses',{...prompt,input:items,model:alias,client_metadata:{'x-codex-turn-metadata':meta}},
      {'x-codex-turn-metadata':meta,'x-codex-routing-hint':'model='+alias,...extra})
    await reply.text()
    assert.equal(reply.status,200)
  }
  await submit(delegated.slug,input)
  r.quota.update(rate(5,10,true))
  await submit(delegated.slug,[...input,trigger])
  assert.equal(r.events.at(-1)[3],'handoff')
  r.quota.update(rate(5,10,true))
  await submit(delegated.slug,[windowItem,...input],{forbid:'yes'})
  await submit(delegated.slug,[windowItem,...input])
  await submit(direct.slug,[windowItem,...input])
  await submit(delegated.slug,input)
  assert.deepEqual(r.targets().slice(1),['a.test','chatgpt.com','chatgpt.com','c.test','c.test','a.test','a.test'])
  for(const req of r.calls.slice(1)){
    assert.equal(JSON.parse(req.body).model,prompt.model)
    assert.equal(req.headers['x-codex-routing-hint'],'model='+prompt.model)
    assert.equal(JSON.parse(req.headers['x-codex-turn-metadata']).model,prompt.model)
    assert.equal(JSON.parse(JSON.parse(req.body).client_metadata['x-codex-turn-metadata']).model,prompt.model)
    if(!req.url.includes('chatgpt.com'))assert.ok(!req.headers.cookie)
  }
})

test('compaction-only aliases return immediately, preserve the window and leave legacy direct calls pinned',async t=>{
  const r=await setup(t,withList(success))
  r.config.mode='official'
  const source={...sites[0],excludeFromAuto:true,models:[prompt.model],compactTarget:'auto'}
  r.config.providers=parseProviders([source,sites[2]])
  const old=await r.models()
  const [prior,direct]=(await old.json()).models.slice(2)
  r.config.providers=parseProviders([{...source,compactTarget:'compact'},sites[2]])
  const current=await r.models()
  assert.notEqual(current.headers.get('etag'),old.headers.get('etag'))
  const [model,legacy]=(await current.json()).models.slice(2)
  assert.equal(model.slug,prior.slug)
  assert.deepEqual([model.visibility,legacy.visibility,legacy.slug],['list','hide',direct.slug])
  assert.match(model.display_name,/委托压缩/)
  const items=[windowItem,...input]
  async function post(data,alias=model.slug,path='/responses'){
    const result=await r.request(path,{...prompt,model:alias,input:data})
    await result.text()
    assert.equal(result.status,200)
    const body=JSON.parse(r.calls.at(-1).body)
    assert.equal(body.model,prompt.model)
    assert.deepEqual(body.input[0],windowItem)
  }
  r.quota.configure()
  r.quota.update(rate(10,12,true))
  await post([...items,trigger])
  assert.equal(r.events.at(-1)[3],'compact')
  await post(items)
  r.quota.update(rate(99,99,true))
  await post(items,model.slug,'/responses/compact')
  assert.equal(r.events.at(-1)[3],'compact')
  await post(items)
  await post([...items,trigger],direct.slug)
  assert.deepEqual(r.targets().slice(2),['chatgpt.com','a.test','c.test','a.test','a.test'])
})

test('automatic routing distinguishes compact requests, readable windows and ordinary turns',async t=>{
  const r=await setup(t)
  const source={...sites[0],compactTarget:'compact'}
  const other={...sites[2],compactTarget:'auto'}
  r.config.providers=[other,source]
  r.quota.update(rate(100,50))
  const packed=[{...windowItem,type:'compaction_summary'},...input]
  assert.equal((await r.request('/responses',{...prompt,input:[...packed,trigger]})).status,400)
  assert.equal(r.calls.length,0)
  await (await r.request('/responses',{...prompt,input:packed})).text()
  await (await r.request()).text()
  r.config.providers=[source,sites[2]]
  await (await r.request('/responses',{...prompt,input:[...packed,trigger]})).text()
  await (await r.request('/responses',{...prompt,input:packed})).text()
  assert.deepEqual(r.targets(),['a.test','c.test','c.test','a.test'])
})

test('a changed handoff policy blocks an in-flight dispatch, and an unreadable window never sends a second generation',async t=>{
  const source={...sites[0],compactTarget:'auto'}
  const r=await setup(t,()=>response(400,{error:{code:'invalid_encrypted_content',message:'Invalid compaction cmp_prior'}}),
    async()=>{r.config.providers=[{...source,compactTarget:'compact'},sites[2]];return true})
  r.config.mode=source.id
  r.config.providers=[source,sites[2]]
  r.quota.configure()
  r.quota.update(rate(99,99,true))
  const data={...prompt,input:[windowItem,encrypted,...input]}
  assert.equal((await r.request('/responses',data)).status,503)
  assert.equal(r.calls.length,0)
  assert.equal((await r.request('/responses',data)).status,400)
  assert.deepEqual(r.targets(),['a.test'])
  assert.deepEqual(JSON.parse(r.calls[0].body).input[0],windowItem)
})

test('delegation respects reserve, disabled or manual targets, remote references and live changes',async t=>{
  const source={...sites[0],compactTarget:'auto'}
  for(const mode of ['north','auto']) {
    const r=await setup(t)
    r.config.mode=mode
    r.quota.configure()
    r.quota.update(rate(99,50,true))
    r.config.providers=[source,{...sites[2],excludeFromAuto:true}]
    const data={...prompt,input:[...input,trigger]}
    for(const path of ['/responses','/responses/compact'])assert.equal((await r.request(path,data)).status,400)
    r.config.providers=[source,sites[2]]
    assert.equal((await r.request('/responses',{...data,previous_response_id:'resp_1'})).status,400)
    assert.equal(r.calls.length,0)
    await (await r.request('/responses',data)).text()
    assert.deepEqual(r.targets(),['c.test'])
  }
  const r=await setup(t,success,async()=>{r.config.providers=sites;return true})
  r.config.mode='north'
  r.config.providers=[source,sites[2]]
  r.quota.update(rate(100,10))
  assert.equal((await r.request('/responses',{...prompt,input:[windowItem]})).status,503)
  assert.equal(r.calls.length,0)
})

test('call IDs are stable on full HTTP history, compaction and native quota failover',async t=>{
  const r=await setup(t,withList(req=>req.headers.refuse && req.headers.cookie?noQuota():success()))
  r.config.providers=modelSites()
  r.config.officialModels=[prompt.model]
  const {models}=await (await r.models()).json()
  const data={model:prompt.model,input:[...mixedCalls,{type:'message',content:'call_a'},trigger]}
  const expected=structuredClone(data)
  expected.input[0].id='ctc_a'
  expected.input[2].id='fc_b'
  for(const [mode,model] of [['official',prompt.model],['auto',prompt.model],['north',prompt.model],
    ['north',models[2].slug],['official',models[3].slug]]) {
    r.config.mode=mode
    for(const path of ['/responses','/responses/compact']) {
      const result=await r.request(path,zstdCompressSync(JSON.stringify({...data,model})),{'content-encoding':'zstd'})
      await result.text()
      assert.equal(r.calls.at(-1).headers['content-encoding'],undefined)
      assert.deepEqual(JSON.parse(r.calls.at(-1).body),expected)
    }
  }
  r.config.mode='auto'
  await (await r.request('/responses',data,{refuse:'yes'})).text()
  assert.deepEqual(r.targets().slice(-2),hosts.slice(0,2))
  for(const req of r.calls.slice(-2))assert.deepEqual(JSON.parse(req.body),expected)
})

test('ID repair respects linked items, missing IDs, collisions, opaque tools and unrelated values',()=>{
  const nested={type:'additional_tools',tools:mixedCalls}
  for(const entries of [[...mixedCalls,{type:'item_reference',id:'call_a'}],
    [nested,{...mixedCalls[0],id:'ctc_valid'},{...mixedCalls[0],id:'call_unrelated'},
      {type:'function_call',call_id:'call_c'},{type:'future',id:'call_a',call_id:'call_a'}]]) {
    const raw=Buffer.from(JSON.stringify({input:entries}))
    assert.strictEqual(relayBody(JSON.parse(raw),raw),raw)
  }
  const data={input:[{...mixedCalls[0]},{type:'custom_tool_call',id:'ctc_a',call_id:'call_z'}]}
  const {input:fixed}=JSON.parse(relayBody(data,Buffer.alloc(0)))
  assert.equal(fixed[0].id,undefined)
  assert.equal(fixed[0].call_id,'call_a')
  assert.equal(fixed[1].id,'ctc_a')
})

test('recover rejected reasoning once per account, thread and endpoint without losing subsequent reasoning',async t=>{
  const r=await setup(t,req=>JSON.parse(req.body).input.some(i=>i.encrypted_content==='old')?
    response(400,invalid):success())
  const data={model:prompt.model,client_metadata:{thread_id:'thread'},input:[windowItem,encrypted,
    {...encrypted,id:'rs_empty',summary:[]},...input,{type:'agent_message',content:'untouched'}]}
  const {encrypted_content,id,...summary}=encrypted
  for(const mode of ['official','north','studio']) {
    r.config.mode=mode
    const before=r.calls.length
    const answer=await r.request('/responses',data)
    assert.equal(answer.status,200)
    assert.equal(r.calls.length,before+2)
    assert.equal(r.calls.at(-1).url,r.calls.at(-2).url)
    const actual=JSON.parse(r.calls.at(-1).body).input
    assert.deepEqual(actual.slice(0,2),[windowItem,summary])
    assert.deepEqual(actual.slice(2),JSON.parse(r.calls.at(-2).body).input.slice(3))
    const fresh={...encrypted,id:'rs_fresh',encrypted_content:'fresh'}
    await r.request('/responses',{...data,input:[...data.input,fresh]})
    assert.equal(r.calls.length,before+3)
    assert.deepEqual(JSON.parse(r.calls.at(-1).body).input,[...actual,fresh])
  }
  const before=r.calls.length
  for(const headers of [{...chat,'chatgpt-account-id':'bob'},chat]) {
    r.config.providers=[{...sites[2],key:'changed'}]
    await r.request('/responses',data,headers)
  }
  assert.equal(r.calls.length,before+4)
})

test('refusal retries are bounded, scoped to reasoning and never follow visible output or usage',async t=>{
  for(const [status,error,expected] of [
    [400,invalid,2],[422,invalid,2],[403,invalid,1],[500,invalid,1],[400,{...invalid,usage:{}},1],
    [400,{...invalid,output:[{type:'message'}]},1],[400,{error:{...invalid.error,param:'input[0].encrypted_content'}},1],
    [400,{error:{...invalid.error,message:'The encrypted content for item cmp_prior could not be verified.'}},1],
    [400,{error:{code:'invalid_value',message:'invalid_encrypted_content'}},1]
  ]) {
    const r=await setup(t,()=>response(status,error))
    r.quota.update(rate(100,20))
    const result=await r.request('/responses/compact',{...prompt,input:[windowItem,encrypted]})
    assert.deepEqual(await result.json(),error)
    assert.deepEqual(r.targets(),Array(expected).fill('a.test'))
    for(const req of r.calls)assert.deepEqual(JSON.parse(req.body).input[0],windowItem)
  }
  const r=await setup(t,()=>response(400,invalid))
  for(const mode of ['official','north']) {
    r.config.mode=mode
    const result=await r.request('/responses',{...prompt,input:[windowItem]})
    assert.deepEqual(await result.json(),invalid)
    assert.equal(r.events.at(-1)[1],'encrypted')
  }
  assert.deepEqual(r.targets(),hosts.slice(0,2))
})

test('only the rejected reasoning item changes when its position is known',async t=>{
  const r=await setup(t,(_req,n)=>n===1?response(400,{error:{...invalid.error,param:'input[1].encrypted_content'}}):success())
  r.config.mode='official'
  const fresh={...encrypted,id:'rs_fresh',encrypted_content:'keep'}
  const data={...prompt,input:[windowItem,encrypted,fresh,...mixedCalls]}
  const bytes=zstdCompressSync(JSON.stringify(data))
  for(let n=0;n<2;n++)await r.request('/responses',bytes,{'content-encoding':'zstd'})
  assert.equal(r.calls.length,3)
  for(const req of r.calls.slice(1)) {
    assert.equal(req.headers['content-encoding'],undefined)
    const {input}=JSON.parse(req.body)
    assert.deepEqual(input[0],windowItem)
    assert.deepEqual(input[1].summary,encrypted.summary)
    assert.equal(input[1].encrypted_content,undefined)
    assert.deepEqual(input[2],fresh)
    assert.equal(input[3].id,'ctc_a')
  }
})

test('successive indexed refusals refer to the submitted window, not the original indexes',async t=>{
  const r=await setup(t,(_req,n)=>n===1 || n===3?
    response(400,{error:{...invalid.error,param:'input[1].encrypted_content'}}):success())
  r.config.mode='north'
  const [keep,bad,bad2,fresh]=['keep','bad','bad2','fresh'].map(id=>({...encrypted,id:'rs_'+id,summary:[]}))
  for(const input of [[keep,bad],[keep,bad,bad2,fresh],[keep,bad,bad2,fresh]]) {
    const reply=await r.request('/responses',{...prompt,input})
    await reply.text()
  }
  assert.deepEqual(r.calls.map(c=>JSON.parse(c.body).input),
    [[keep,bad],[keep],[keep,bad2,fresh],[keep,fresh],[keep,fresh]])
})

test('a failed retry with HTTP 200 cannot change later history',async t=>{
  for(const mode of ['official','north'])for(const failure of [
    ()=>response(200,[frame('response.failed',{response:{error:invalid.error}})],true),
    ()=>response(200,{status:'failed',error:invalid.error}),
    ()=>response(200,[frame('response.incomplete')],true)
  ]) {
    const r=await setup(t,(_req,n)=>n===1?response(400,invalid):n===2?failure():success())
    r.config.mode=mode
    const data={...prompt,input:[windowItem,encrypted]}
    for(let n=0;n<2;n++)await (await r.request('/responses',data)).text()
    assert.equal(r.calls.length,3)
    assert.deepEqual(JSON.parse(r.calls[2].body).input,data.input)
  }
})

test('a reasoning ID in a refusal narrows recovery without changing other encrypted items',async t=>{
  for(const id of ['rs_old','rs_absent']) {
    const r=await setup(t,(_req,n)=>n===1?
      response(400,{error:{...invalid.error,message:'Invalid content for item '+id+'.'}}):success())
    const fresh={...encrypted,id:'rs_new'}
    r.config.mode='official'
    await (await r.request('/responses',{...prompt,input:[encrypted,fresh]})).text()
    assert.equal(r.calls.length,id==='rs_old'?2:1)
    const items=JSON.parse(r.calls.at(-1).body).input
    assert.deepEqual(items[1],fresh)
    assert.equal(items[0].encrypted_content,id==='rs_old'?undefined:encrypted.encrypted_content)
  }
})

test('remote references, changed route, streaming errors and oversized rejections never authorize recovery',async t=>{
  for(const mode of ['official','north']) {
    for(const kind of ['reference','changed','stream','too large','previous']) {
      const r=await setup(t,()=>{
        if(kind==='changed')r.config.mode='studio'
        if(kind==='stream')return response(400,[frame('error',invalid)],true)
        if(kind==='too large')return response(400,[JSON.stringify(invalid),' '.repeat(70000)])
        return response(400,invalid)
      })
      r.config.mode=mode
      const body={...prompt,input:[encrypted]}
      if(kind==='reference')body.input.push({id:'ref',type:'item_reference'})
      if(kind==='previous')body.previous_response_id='resp_1'
      const res=await r.request('/responses',body)
      assert.equal(res.status,400)
      await res.text()
      assert.equal(r.calls.length,1)
    }
  }
})

test('an explicit missing standalone endpoint affects compaction only and never changes fixed routes',async t=>{
  const r=await setup(t,req=>req.url.endsWith('/compact')?response(404,{error:{code:'endpoint_not_found'}}):
    req.url.includes('c.test')?response(200,{id:'resp_c',output:[windowItem]}):success())
  r.config.providers=[{...sites[0],compactEndpoint:true},sites[2]]
  const body={...prompt,input:[...input,trigger]}
  r.quota.update(rate(100,50))
  for(let n=0;n<2;n++) {
    const reply=await r.request('/responses',body)
    assert.match(await reply.text(),/response.output_item.done/)
  }
  assert.deepEqual(JSON.parse(r.calls[1].body).input.at(-1),trigger)
  await r.request()
  r.config.mode='north'
  assert.equal((await r.request('/responses',body)).status,404)
  assert.deepEqual(r.targets(),['a.test','c.test','c.test','a.test','a.test'])
})

test('a model with no route for the compact API format can fail over only for automatic compaction',async t=>{
  const error={type:'invalid_model_error',message:'model not found: gpt-6 (all candidates were removed by api_format: compact)'}
  const body={...prompt,input:[...input,trigger]}
  const r=await setup(t,req=>req.url.includes('a.test')?response(422,{error}):response(200,{id:'resp_c',output:[windowItem]}))
  r.config.providers=[{...sites[0],compactEndpoint:true},sites[2]]
  r.quota.update(rate(100,50))
  for(let i=0;i<2;i++)assert.match(await (await r.request('/responses',body)).text(),/cmp_prior/)
  assert.equal((await r.request('/responses',{...prompt,input:[windowItem,...input]})).status,200)
  assert.equal((await r.request()).status,422)
  r.config.mode='north'
  assert.deepEqual(await (await r.request('/responses',body)).json(),{error})
  assert.equal(r.events.at(-1)[1],'compactUnsupported')
  assert.deepEqual(r.targets(),['a.test','c.test','c.test','c.test','a.test','a.test'])
  for(const data of [{error,usage:{}},{error,output:[windowItem]},{error:{...error,message:'model not found: gpt-6'}},
    {error:{...error,code:'invalid_input'}}]) {
    const other=await setup(t,()=>response(422,data))
    other.quota.update(rate(100,50))
    assert.equal((await other.request('/responses/compact',prompt)).status,422)
    assert.deepEqual(other.targets(),['a.test'])
  }
})

test('only a selected site converts a terminal trigger, preserving the prefix, usage and real compaction item',async t=>{
  const data={...prompt,instructions:'keep',input:[...mixedCalls,input[4],{type:'configuration_update',reasoning:{effort:'high'}},trigger]}
  const packed=gzipSync(JSON.stringify({id:'resp_compact',output:[input[4],windowItem],
    usage:{input_tokens:300}}))
  const r=await setup(t,req=>req.url.endsWith('/compact')?{status:200,headers:{'content-type':'application/json',
    'content-encoding':'gzip','content-length':packed.length},stream:Readable.from([packed])}:success())
  r.config.mode='north'
  r.config.providers=parseProviders([{...sites[0],compactEndpoint:true},sites[2]])
  const reply=await r.request('/responses',data)
  assert.equal(reply.headers.get('content-type'),'text/event-stream')
  assert.equal(reply.headers.get('content-encoding'),null)
  const frames=(await reply.text()).split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6)))
  assert.deepEqual(frames[1].item,windowItem)
  assert.equal(frames[2].response.usage.input_tokens,300)
  const [req]=r.calls
  assert.equal(req.url,sites[0].baseUrl+'/responses/compact')
  assert.equal(req.headers.accept,'application/json')
  const compact=JSON.parse(req.body)
  assert.deepEqual(Object.keys(compact).sort(),['input','instructions','model','prompt_cache_key'])
  assert.equal(compact.input.length,5)
  assert.deepEqual(compact.input.at(-1),input[4])
  assert.equal(compact.input[0].id,'ctc_a')
  for(const extra of [{input:[trigger,...input]},{input:'compaction_trigger'},{previous_response_id:'resp_x'},
    {input:[{type:'item_reference',id:'msg_1'},trigger]},
    {stream:false},{input:[trigger,trigger]}])await r.request('/responses',{...data,...extra})
  r.config.mode='studio'
  await r.request('/responses',data)
  assert.ok(r.calls.slice(1).every(c=>c.url.endsWith('/responses')))
  assert.deepEqual(JSON.parse(r.calls.at(-1).body).input.at(-1),trigger)
})

test('native compaction reports a missing or duplicate item without replaying a paid stream',async t=>{
  for(const items of [[...mixedCalls.slice(0,3)],[windowItem],[windowItem,windowItem]]) {
    const sse=[...items.map(item=>frame('response.output_item.done',{item})),frame('response.completed')]
    const r=await setup(t,()=>response(200,sse,true))
    r.config.mode='north'
    const result=await r.request('/responses',{...prompt,input:[...input,trigger]})
    assert.equal(await result.text(),sse.join(''))
    assert.equal(r.events.at(-1)[1],items.length===1?'http':'compact')
    assert.equal(r.calls.length,1)
  }
})

test('never fabricate a compacted window or retry a malformed paid success',async t=>{
  for(const output of [[],[{}],[{type:'compaction'}],[windowItem,windowItem],[windowItem,...mixedCalls],
    [{type:'message',role:'user',content:'new content'},windowItem]]) {
    const r=await setup(t,()=>response(200,{output}))
    r.config.providers=[{...sites[0],compactEndpoint:true},sites[2]]
    r.quota.update(rate(100,20))
    const result=await r.request('/responses',{...prompt,input:[...input,trigger]})
    assert.equal(result.status,400)
    assert.match((await result.json()).error.message,/compaction/)
    assert.deepEqual(r.targets(),['a.test'])
  }
})

test('untrusted origins, wrong paths and invalid provider URLs are denied',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  assert.equal((await fetch(r.address+'/responses')).status,404)
  assert.equal((await r.request('/responses',prompt,{origin:'https://other.test'})).status,404)
  assert.throws(()=>parseProviders([{id:'http',baseUrl:'http://other.test',key:'x'}]))
  assert.throws(()=>parseProviders([{id:'bad',baseUrl:'https://a.test?a=1',key:'x'}]))
  assert.deepEqual(r.calls,[])
})

const savedAudio={type:'input_audio',file_id:'file_audio'}
const linkedInputs=[
  {previous_response_id:'resp_saved',input:'continue'},
  {conversation:'conv_saved',input:[]},
  {conversation:{id:'conv_saved'},input:'continue'},
  {prompt:{id:'pmpt_saved',variables:{text:'hello'}}},
  {input:[{type:'item_reference',id:'item_saved'}]},
  {input:[{id:'item_saved'}]},
  {input:[{role:'user',content:[{type:'input_file',file_id:'file_saved'}]}]},
  {input:[{type:'message',role:'user',content:[{type:'input_image',file_id:'file_saved'}]}]},
  {input:[{type:'function_call_output',call_id:'c',output:[{type:'input_file',file_id:'file_saved'}]}]},
  {input:[{type:'message',role:'user',content:[{type:'input_text',text:'listen'},savedAudio]}]},
  {input:[{type:'function_call_output',call_id:'c',output:[savedAudio]}]},
  {input:[{type:'custom_tool_call_output',call_id:'c',output:[savedAudio]}]},
  {input:[{type:'computer_call_output',call_id:'c',output:{type:'computer_screenshot',file_id:'file_saved'}}]},
  {input:'continue',tools:[{type:'file_search',vector_store_ids:['vs_saved']}]},
  {input:[],tools:[{type:'image_generation',input_image_mask:{file_id:'file_saved'}}]},
  {input:[],tools:[{type:'code_interpreter',container:'cntr_saved'}]},
  {input:[{type:'additional_tools',tools:[{type:'code_interpreter',container:{type:'auto',file_ids:['file_saved']}}]}]},
  {input:[{type:'tool_search_output',tools:[{type:'shell',environment:{type:'container_reference',container_id:'cntr_saved'}}]}]},
  {input:[{type:'configuration_update',tools:{add:[{type:'shell',environment:{type:'container_auto',file_ids:['file_saved']}}]}}]},
  {input:[],tools:[{type:'shell',environment:{type:'container_auto',skills:[{type:'skill_reference',skill_id:'skill_saved'}]}}]},
  {input:[{type:'code_interpreter_call',container_id:'cntr_saved'}]},
  {input:[{type:'shell_call',environment:{type:'container_reference',container_id:'cntr_saved'}}]}
]

test('a pinned endpoint resolves its own references on responses and compaction',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  r.quota.update(rate(100,40))
  for(const path of ['/responses','/responses/compact'])for(const fields of linkedInputs) {
    const body={model:prompt.model,prompt_cache_key:'original',...fields}
    const answer=await r.request(path,zstdCompressSync(JSON.stringify({...body,identity:'internal'})),
      {'content-encoding':'zstd'})
    assert.equal(answer.status,200)
    const sent=r.calls.at(-1)
    assert.equal(sent.url,sites[0].baseUrl+path)
    assert.equal(sent.headers.authorization,'Bearer a-key')
    assert.equal(sent.headers['chatgpt-account-id'],undefined)
    assert.deepEqual(JSON.parse(sent.body),body)
  }
  assert.equal(r.calls.length,linkedInputs.length*2)
})

test('a pinned endpoint reports a missing reference without a rewrite or a second attempt',async t=>{
  const error={error:{code:'previous_response_not_found',message:'No saved response'}}
  const r=await setup(t,()=>response(404,error))
  r.config.mode='studio'
  const body=Buffer.from(JSON.stringify({model:prompt.model,...linkedInputs[0]},null,2))
  const answer=await r.request('/responses',body)
  assert.equal(answer.status,404)
  assert.deepEqual(await answer.json(),error)
  assert.deepEqual(r.targets(),['c.test'])
  assert.deepEqual(r.calls[0].body,body)
})

test('automatic reserve does not send remote references or missing input to any site',async t=>{
  const r=await setup(t)
  r.quota.configure()
  r.quota.update(rate(95,40,true))
  const withMetadata={input:[{id:'item_saved',internal_chat_message_metadata_passthrough:{}}]}
  for(const path of ['/responses','/responses/compact'])for(const fields of [{},{input:null},withMetadata,...linkedInputs]) {
    const answer=await r.request(path,{model:prompt.model,...fields})
    assert.equal(answer.status,400)
    assert.match((await answer.json()).error.message,/original provider/)
  }
  assert.deepEqual(r.calls,[])
  assert.ok(r.events.every(([site,kind])=>site==='local' && kind==='context'))
})

test('an audio file in tool output keeps a quota refusal on the original provider',async t=>{
  const r=await setup(t,noQuota)
  const body={...prompt,input:input.map(i=>i.type==='function_call_output'?{...i,output:[savedAudio]}:i)}
  const answer=await r.request('/responses',body)
  assert.equal(answer.status,429)
  assert.equal((await answer.json()).error.type,'usage_limit_reached')
  assert.deepEqual(r.targets(),['chatgpt.com'])
  assert.deepEqual(JSON.parse(r.calls[0].body),body)
})

test('an official quota refusal survives intact when the request cannot move',async t=>{
  for(const sse of [false,true]) {
    const failure={error:{code:'usage_limit_reached',resets_in_seconds:120}}
    const data=sse?frame('response.created')+frame('response.failed',{response:failure}):JSON.stringify(failure)
    const r=await setup(t,(_,n)=>{
      if(n>1)return success()
      const remote=response(sse?200:429,[gzipSync(data)],sse)
      remote.headers['content-encoding']='gzip'
      remote.headers['retry-after']='120'
      return remote
    })
    const bytes=zstdCompressSync(JSON.stringify({model:prompt.model,...linkedInputs[0]}))
    const answer=await r.request('/responses',bytes,{'content-encoding':'zstd'})
    assert.equal(answer.status,sse?200:429)
    assert.equal(answer.headers.get('retry-after'),'120')
    assert.equal(await answer.text(),data)
    assert.deepEqual(r.calls[0].body,bytes)
    assert.deepEqual(r.events.at(-1),['official','quota',answer.status])
    assert.equal(r.quota.decision('alice',prompt.model)?.reason,'exhausted')
    assert.equal((await r.request()).status,200)
    assert.deepEqual(r.targets(),['chatgpt.com','a.test'])
  }
})

test('inline attachments, cache markers and reference examples remain portable',async t=>{
  const r=await setup(t)
  r.quota.update(rate(100,40))
  const body={model:prompt.model,metadata:{previous_response_id:'example'},tools:[
    {type:'function',name:'example',parameters:{examples:linkedInputs}},
    {type:'code_interpreter',container:{type:'auto',file_ids:[]}},
    {type:'shell',environment:{type:'local'}},
    {type:'image_generation',input_image_mask:{image_url:'data:image/png;base64,QQ=='}}
  ],input:[
    {id:'msg_1',role:'user',content:[{type:'input_file',file_data:'data:text/plain;base64,QQ=='},
      {type:'input_image',image_url:'https://images.test/item.png'},
      {type:'input_audio',audio_url:'https://media.test/item.wav'},
      {type:'input_text',text:JSON.stringify(linkedInputs)}]},
    {type:'function_call_output',call_id:'c',output:JSON.stringify(linkedInputs)},
    {type:'computer_call_output',call_id:'shot',output:{type:'computer_screenshot',image_url:'data:image/png;base64,QQ=='}},
    {type:'prompt_cache_breakpoint'}]}
  assert.equal((await r.request('/responses',body)).status,200)
  assert.deepEqual(r.targets(),['a.test'])
  assert.deepEqual(JSON.parse(r.calls[0].body),body)
})

test('6% to 4% live official header switches on the next request without a poll',async t=>{
  const r=await setup(t,(_req,n)=>{
    const res=success()
    res.headers['x-codex-primary-window-minutes']='300'
    res.headers['x-codex-primary-used-percent']=n===1?'96':'4'
    return res
  })
  r.quota.configure()
  r.quota.update(rate(94,55,true))
  await r.request(); await r.request(); await r.request()
  assert.deepEqual(r.targets(),['chatgpt.com','a.test','a.test'])
  assert.equal(r.quota.windows[0].used,96)
})
test('SSE updates after text survive arbitrary byte splits and the original stream is untouched',async t=>{
  const data=frame('response.output_text.delta',{delta:'你好'})+
    frame('codex.rate_limits',{rate_limits:{secondary:{window_minutes:10080,used_percent:98}}})+
    frame('response.completed')
  const r=await setup(t,(_req,n)=>n===1?response(200,Array.from(Buffer.from(data),b=>Buffer.from([b])),true):success())
  r.quota.configure()
  r.quota.update(rate(10,70,true))
  assert.equal(await (await r.request()).text(),data)
  await r.request()
  assert.deepEqual(r.targets(),['chatgpt.com','a.test'])
})
test('direct official streams update the next automatic turn even without a key',async t=>{
  const data=frame('response.output_text.delta',{delta:'first'})+
    frame('codex.rate_limits',{rate_limits:{primary:{window_minutes:300,used_percent:96}}})+frame('response.completed')
  for(const [mode,strict] of [['auto',true],['auto',false],['official',false]]) {
    const r=await setup(t,()=>response(200,[data],true))
    r.quota.configure()
    r.quota.update(rate(94,55,true))
    Object.assign(r.config,{mode,strictReserve:strict,providers:[]})
    assert.equal(await (await r.request()).text(),data)
    r.config.mode='auto'
    if(!strict)r.config.providers=sites
    assert.equal((await r.request()).status,strict?400:200)
    assert.deepEqual(r.targets(),strict?[hosts[0]]:[hosts[0],hosts[1]])
  }
})

test('a direct stream records a scoped reserve only for the named model',async t=>{
  const data=frame('codex.rate_limits',{metered_limit_name:'codex_special',
    rate_limits:{primary:{window_minutes:300,used_percent:96}}})
  const r=await setup(t,(_,n)=>n===1?response(200,[data],true):success())
  r.quota.configure()
  r.quota.update(rate(30,40,true))
  r.config.mode='official'
  await (await r.request('/responses',prompt,{'x-codex-turn-metadata':JSON.stringify({model:prompt.model})})).text()
  r.config.mode='auto'
  await r.request()
  await r.request('/responses',{...prompt,model:'gpt-5'})
  assert.deepEqual(r.targets(),['chatgpt.com','a.test','chatgpt.com'])
})

test('strict reserve records an official refusal even when no site permits automatic selection',async t=>{
  for(const sse of [true,false]) {
    const error={code:'usage_limit_reached'}
    const r=await setup(t,()=>sse?response(200,[frame('response.failed',{response:{error}})],true):response(429,{error}))
    r.config.strictReserve=true
    r.config.providers=[{...sites[0],excludeFromAuto:true}]
    r.quota.update(rate(20,40,true))
    const first=await r.request()
    assert.match(await first.text(),/usage_limit_reached/)
    assert.equal((await r.request()).status,400)
    assert.deepEqual(r.targets(),['chatgpt.com'])
  }
})

test('third-party frames pass through without changing official windows',async t=>{
  const data=frame('codex.rate_limits',{rate_limits:{primary:{window_minutes:300,used_percent:99}}})+
    frame('response.output_item.added')+frame('response.completed',{response:{usage:{input_tokens:34,output_tokens:12}}})
  const r=await setup(t,()=>response(200,[data],true))
  r.quota.configure()
  r.quota.update(rate(10,70,true))
  r.config.mode='north'
  assert.equal(await (await r.request()).text(),data)
  assert.equal(r.quota.decision('alice'),null)
})
test('strict mode when keys are missing, ordinary manual modes untouched',async t=>{
  const r=await setup(t)
  r.quota.configure()
  r.quota.update(rate(96,20,true))
  r.config.providers=[];r.config.strictReserve=true
  assert.equal((await r.request()).status,400)
  await r.request('/audio/speech')
  r.config.mode='official';await r.request()
  r.config.mode='auto';r.config.strictReserve=false;await r.request()
  assert.deepEqual(r.targets(),Array(3).fill('chatgpt.com'))
})
test('compaction failure cooldown skips only that endpoint and model, successful recovery is automatic',async t=>{
  let now=5000
  const r=await setup(t,(req,n)=>n===1?response(404,{}):
    req.url.endsWith('/compact')?response(200,{output:[{type:'compaction',encrypted_content:'test'}]}):success())
  r.quota.now=()=>now
  r.quota.update(rate(100,40,false,'alice',now))
  const compact=(model=prompt.model)=>r.request('/responses/compact',{model,input})
  await compact();await compact();await r.request();await compact('gpt-5')
  assert.deepEqual(r.targets(),['a.test','c.test','c.test','a.test','a.test'])
  now+=301
  r.quota.update(rate(100,40,false,'alice',now))
  await compact()
  assert.equal(r.targets().at(-1),'a.test')
})
test('manual-only sites never enter automatic reserve or failover, including IM and compaction',async t=>{
  const r=await setup(t,req=>req.url.startsWith('https://chatgpt.com')?noQuota():success())
  r.config.codexIm=true
  r.config.providers=[{...sites[0],excludeFromAuto:true},sites[2]]
  await r.request()
  await r.request('/responses/compact',prompt,{originator:'codex-im'})
  assert.deepEqual(r.targets(),['chatgpt.com','c.test','c.test'])
  const rejected=await setup(t,()=>response(401,{}))
  rejected.quota.update(rate(100,20))
  rejected.config.providers=[sites[0],{...sites[2],excludeFromAuto:true}]
  assert.equal((await rejected.request()).status,403)
  assert.deepEqual(rejected.targets(),['a.test'])
})

test('excluding every site respects strict reserve and keeps pinned and picker routes available',async t=>{
  const r=await setup(t,withList(success))
  r.config.providers=[{...modelSites()[0],excludeFromAuto:true}]
  r.quota.configure()
  r.quota.update(rate(96,20,true))
  const {models}=await (await r.models()).json()
  const model=models.find(m=>m.display_name==='north · '+prompt.model).slug
  assert.equal((await r.request()).status,200)
  r.config.strictReserve=true
  assert.equal((await r.request()).status,400)
  assert.equal(r.events.at(-1)[1],'reserve')
  await r.request('/responses/compact',{...prompt,model})
  r.config.mode='north'
  await r.request()
  r.config.mode='auto'
  r.config.providers=[{...r.config.providers[0],excludeFromAuto:false}]
  await r.request()
  assert.deepEqual(r.targets(),['chatgpt.com','chatgpt.com','a.test','a.test','a.test'])
})

test('a delayed refusal from a replaced site never pauses the new binding',async t=>{
  const r=await setup(t,(_req,n)=>{
    if(n!==1)return success()
    r.config.providers=[{...sites[0],baseUrl:'https://replacement.test/v1'},sites[2]]
    return response(404,{error:{code:'model_not_found'}})
  })
  r.quota.update(rate(100,20))
  await r.request()
  await r.request()
  assert.deepEqual(r.targets(),['a.test','c.test','replacement.test'])
})

test('reordering updates the actual first choice and never mutates in-flight calls',async t=>{
  const r=await setup(t)
  r.quota.update(rate(100,20));await r.request()
  r.config.providers=[sites[2],sites[1],sites[0]]
  await r.request()
  r.config.mode='north';await r.request()
  assert.deepEqual(r.targets(),['a.test','c.test','a.test'])
})

test('context, content and permission refusals never disclose input to a second site',async t=>{
  for(const [status,code] of [[400,'context_length_exceeded'],[400,'invalid_encrypted_content'],
    [403,'content_policy_violation'],[403,'permission_denied'],[413,'request_too_large'],[429,'rate_limit_exceeded']]){
    const payload={error:{code,message:'Model not found in the allowed set for this document'}}
    const r=await setup(t,()=>response(status,payload))
    r.quota.update(rate(100,20))
    const reply=await r.request()
    assert.equal(reply.status,status)
    assert.deepEqual(await reply.json(),payload)
    assert.deepEqual(r.targets(),['a.test'])
  }
})

test('typed refusals and missing inputs do not imply a missing model or compact endpoint',async t=>{
  for(const [path,status,error] of [
    ['/responses/compact',404,{type:'permission_denied',message:'Access denied'}],
    ['/responses/compact',404,{type:'invalid_request_error',message:'Referenced input file not found'}],
    ['/responses/compact',404,{message:'File not found'}],
    ['/responses',400,{type:'permission_denied',message:'Model not found in the allowed set'}]
  ]) {
    const r=await setup(t,(_,n)=>n===1?response(status,{error}):success())
    r.quota.update(rate(100,40))
    const reply=await r.request(path)
    assert.deepEqual(r.targets(),['a.test'])
    assert.deepEqual(await reply.json(),{error})
    await (await r.request(path)).text()
    assert.deepEqual(r.targets(),['a.test','a.test'])
  }
})

test('a bare missing compact endpoint can fail over, an unrelated plain-text 404 cannot',async t=>{
  for(const [data,advance] of [[['404 page not found\n'],true],[['Referenced file not found'],false],
    [{error:{type:'endpoint_not_found'}},true],[{error:{code:'endpoint_not_found'}},true]]) {
    const r=await setup(t,(_,n)=>n===1?response(404,data):success())
    r.quota.update(rate(100,40))
    await (await r.request('/responses/compact')).text()
    assert.deepEqual(r.targets(),advance?['a.test','c.test']:['a.test'])
  }
})

test('a named quota refusal applies only to its model even without numeric windows',async t=>{
  const r=await setup(t,(_,n)=>{
    if(n!==1)return success()
    const reply=noQuota()
    reply.headers['x-codex-active-limit']='codex_special'
    return reply
  })
  r.quota.configure()
  r.quota.update(rate(20,50,true))
  await (await r.request()).text()
  await (await r.request('/responses',{...prompt,model:'gpt-5'})).text()
  assert.deepEqual(r.targets(),['chatgpt.com','a.test','chatgpt.com'])
  assert.equal(r.quota.decision('alice',prompt.model)?.scoped,true)
})

test('a quota event mixed with output in either order affects only the following request',async t=>{
  const text=frame('response.output_text.delta',{delta:'first'})
  const error=frame('response.failed',{response:{error:{code:'usage_limit_reached'}}})
  for(const stream of [text+error,error+text]) {
    const r=await setup(t,(_req,n)=>n===1?response(200,[stream],true):success())
    r.quota.update(rate(10,50,true))
    assert.equal(await (await r.request()).text(),stream)
    assert.deepEqual(r.targets(),['chatgpt.com'])
    await r.request()
    assert.deepEqual(r.targets(),['chatgpt.com','a.test'])
  }
})

test('large completed frames are forwarded intact for a paid response',async t=>{
  const big=frame('response.completed',{response:{output:['x'.repeat(170000)],usage:{input_tokens:100,output_tokens:9}}})
  const r=await setup(t,()=>response(200,[frame('response.created'),big.slice(0,300),big.slice(300)],true))
  r.config.mode='north'
  assert.equal(await (await r.request()).text(),frame('response.created')+big)
})

test('unsent socket reset falls through to the next approved site with a safe status',async t=>{
  const r=await setup(t,(req,n)=>{
    if(n===1)throw Object.assign(new Error('secret-host/secret-key'),{code:'ECONNRESET',unsent:true})
    return success()
  })
  r.quota.update(rate(100,50))
  assert.equal((await r.request()).status,200)
  assert.deepEqual(r.targets(),['a.test','c.test'])
  assert.deepEqual(r.events[0],['north','connection',0])
  assert.doesNotMatch(JSON.stringify(r.events),/secret-/)
})

test('connection reset has no payload counter and leaves further retries on the original site',async t=>{
  for(const mode of ['auto','north']) {
    const r=await setup(t,()=>{throw Object.assign(new Error('private'),{code:'ECONNRESET',unsent:false})})
    r.config.mode=mode
    r.quota.update(rate(100,50))
    for(let i=0;i<3;i++) {
      const reply=await r.request()
      assert.equal(reply.status,502)
      assert.doesNotMatch(await reply.text(),/private|secret|a-key|a\.test/)
    }
    assert.deepEqual(r.targets(),['a.test','a.test','a.test'])
  }
})

test('Codex sees the opening event before the next event, including in fixed mode', {timeout:2000},async t=>{
  for(const mode of ['auto','north']) {
    const go=Promise.withResolvers()
    t.after(()=>go.resolve())
    const r=await setup(t,()=>({status:200,headers:{'content-type':'text/event-stream'},
      stream:Readable.from((async function*(){
        yield Buffer.from(frame('response.created'))
        await go.promise
        yield Buffer.from(frame('response.completed'))
      })())}))
    r.config.mode=mode
    const reply=await r.request()
    const reader=reply.body.getReader()
    const first=await reader.read()
    assert.match(Buffer.from(first.value).toString(),/response.created/)
    go.resolve()
    assert.match(Buffer.from((await reader.read()).value).toString(),/response.completed/)
    assert.equal((await reader.read()).done,true)
  }
})

test('client retry after disconnect is routed afresh after an explicit mode change',async t=>{
  const r=await setup(t,(_,n)=>{if(n===1)throw new Error('connection reset');return success()})
  r.config.mode='north'
  assert.equal((await r.request()).status,502)
  r.config.mode='official'
  assert.equal((await r.request()).status,200)
  assert.deepEqual(r.targets(),['a.test','chatgpt.com'])
})

test('API sign-in, signed out and stale unaffiliated inference cannot switch to the subscription or a paid site',async t=>{
  const r=await setup(t)
  r.quota.update(rate(100,40))
  for(const login of ['api','signedOut']){
    r.config.login=login
    r.quota.update({login})
    assert.equal(r.quota.verified('alice'),false)
    assert.equal(r.quota.decision('alice'),null)
    for(const mode of ['auto','official','north']){
      r.config.mode=mode
      assert.equal((await r.request()).status,400)
    }
  }
  r.config.login='chatgpt'
  assert.equal((await r.request('/responses',prompt,{'chatgpt-account-id':''})).status,400)
  assert.deepEqual(r.targets(),[])
  assert.equal((await r.request('/audio',prompt,{'chatgpt-account-id':''})).status,200)
  assert.deepEqual(r.targets(),['chatgpt.com'])
})

test('disconnects after an opening, partial data, output or tool events do not cause a retry or a cooldown',async t=>{
  for(const data of ['',': ping\n\n','data: {"type":"response.output_text.delta"',
    frame('response.output_text.delta',{delta:'first'}),
    frame('response.output_item.added',{item:{type:'function_call'}}),
    frame('response.in_progress',{response:{usage:{input_tokens:9}}})]) {
    const r=await setup(t,(_,n)=>n===1?{status:200,headers:{'content-type':'text/event-stream'},
      stream:Readable.from((async function*(){
        yield Buffer.from(frame('response.created')+data)
        await new Promise(resolve=>setTimeout(resolve,20))
        throw Object.assign(new Error('reset'),{code:'ECONNRESET'})
      })())}:success())
    r.quota.update(rate(100,50))
    await assert.rejects(async()=>await (await r.request()).text())
    assert.deepEqual(r.targets(),['a.test'])
    assert.equal((await r.request()).status,200)
    assert.deepEqual(r.targets(),['a.test','a.test'])
  }
})

test('a paid stream ending on keepalives reaches the client as-is',async t=>{
  const events=[frame('response.created'),': ping\n\n']
  const r=await setup(t,()=>response(200,events,true))
  r.quota.update(rate(100,50))
  const result=await r.request()
  assert.equal(result.status,200)
  assert.equal(await result.text(),events.join(''))
  assert.deepEqual(r.targets(),['a.test'])
})

test('a growing conversation keeps its prefix and original cache key across switches and worker restarts',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  const tools=[{type:'function',name:'sum',parameters:{type:'object'}}]
  const start={...prompt,tools,instructions:'stable',prompt_cache_key:'client-key',
    prompt_cache_options:{mode:'explicit',retention:'24h'},input:[...input,{type:'prompt_cache_breakpoint'}]}
  const more={...start,input:[...start.input,{type:'message',role:'user',content:'another turn'}]}
  await r.request('/responses',start)
  r.config.mode='studio'
  await r.request('/responses',more)
  r.config.mode='auto'
  r.quota.update(rate(100,40))
  await r.request('/responses',zstdCompressSync(JSON.stringify(more)),{'content-encoding':'zstd'})
  const [a,b,c]=r.calls.map(call=>JSON.parse(call.body))
  assert.equal(a.prompt_cache_key,start.prompt_cache_key)
  assert.equal(a.prompt_cache_key,b.prompt_cache_key)
  assert.equal(a.prompt_cache_key,c.prompt_cache_key)
  assert.deepEqual(a.prompt_cache_options,start.prompt_cache_options)
  assert.deepEqual(c.prompt_cache_options,start.prompt_cache_options)
  assert.deepEqual(a.input.at(-1),{type:'prompt_cache_breakpoint'})
  assert.deepEqual(c.input.slice(0,a.input.length),a.input)
  assert.deepEqual(c.tools,a.tools)
  assert.equal(c.instructions,a.instructions)
  assert.doesNotMatch(JSON.stringify(r.events),/client-key|private|alice|thread-id|session-id/)
  const restarted=await setup(t)
  restarted.config.mode='north'
  await restarted.request('/responses',more)
  assert.deepEqual(restarted.calls[0].body,r.calls[2].body)
})

test('missing fields stay absent even with a thread ID, including on compaction',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  for(const path of ['/responses','/responses/compact']){
    const body={model:prompt.model,input:[],client_metadata:{thread_id:'child'}}
    await r.request(path,body,{'thread-id':'child','session-id':'root'})
    const req=r.calls.at(-1)
    assert.deepEqual(JSON.parse(req.body),body)
    assert.equal(req.headers['thread-id'],'child')
    assert.equal(req.headers['session-id'],'root')
    assert.equal(req.headers['x-codex-turn-state'],undefined)
  }
})

test('a subagent round-trips native routing headers, metadata and new API fields on both endpoints',async t=>{
  const r=await setup(t,()=>{
    const remote=success()
    remote.headers['x-future-response']='extension'
    remote.headers['x-codex-primary-extension']='future'
    remote.headers['x-codex-secondary-reset-at']='42'
    remote.headers.connection='Keep-Alive, X-Local-Only'
    remote.headers['x-local-only']='not forwarded'
    remote.headers['x-ratelimit-remaining-tokens']='12345'
    return remote
  })
  const turn=JSON.stringify({turn_id:'step',thread_id:'child',session_id:'root',thread_source:'subagent'})
  const fields={'x-codex-turn-metadata':turn,'x-codex-window-id':'child:1','x-client-request-id':'root',
    'session-id':'root','thread-id':'child','x-codex-subagent':'worker','x-future-request':'new=value',
    'x-codex-beta-features':'future=1, x-y','x-codex-turn-state':'server-private',
    'user-agent':'Codex Desktop/1.0 (task-runner; Tokenizer)'}
  const body={model:prompt.model,input:[{type:'message',role:'user',content:'text',metadata:{format:'user'}}],
    client_metadata:{thread_id:'child',session_id:'root','x-codex-turn-metadata':turn,'x-codex-installation-id':'fixture'},
    prompt_cache_key:'codex-key',image:{context_compression:'enabled',metadata:{label:'fixture'}},
    prompt_cache_options:{mode:'explicit',retention:'12h'},prompt_cache_retention:'24h',store:false}
  r.config.mode='north'
  for(const path of ['/responses','/responses/compact']){
    const answer=await r.request(path,body,fields)
    assert.equal(answer.headers.get('x-codex-turn-state'),fields['x-codex-turn-state'])
    assert.equal(answer.headers.get('x-future-response'),'extension')
    assert.equal(answer.headers.get('x-codex-primary-extension'),'future')
    assert.equal(answer.headers.get('x-codex-secondary-reset-at'),null)
    assert.equal(answer.headers.get('x-local-only'),null)
    assert.equal(answer.headers.get('x-ratelimit-remaining-tokens'),'12345')
    await answer.text()
    const req=r.calls.at(-1)
    assert.deepEqual(JSON.parse(req.body),body)
    for(const [k,v] of Object.entries(fields))assert.equal(req.headers[k],v,k)
  }
})

test('authentication stays isolated even when duplicated in extension headers',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  r.config.providers=[...sites,{id:'extra',baseUrl:'https://extra.test',key:'site-secret-fixture'}]
  const extra={'x-opaque':'site-secret-fixture','user-agent':'Codex/1 (chatgpt-private)',
    'x-api-key':'private','api-key':'private','x-chatgpt-workspace':'private','openai-organization':'private'}
  assert.equal((await r.request('/responses',prompt,extra)).status,200)
  const {headers}=r.calls[0]
  for(const k of Object.keys(extra))assert.equal(headers[k],undefined,k)
  assert.equal(headers.authorization,'Bearer a-key')
})

test('native JSON is reused byte for byte, including through decompression and failover',async t=>{
  const r=await setup(t,(_,n)=>n===1?response(401,{}):success())
  r.quota.update(rate(100,40))
  const bytes=Buffer.from('{ "model":"gpt-6.3-astra", "input":"hello", "metadata":{"n":9007199254740993} }\n')
  assert.strictEqual(relayBody(JSON.parse(bytes),bytes),bytes)
  await r.request('/responses',zstdCompressSync(bytes),{'content-encoding':'zstd'})
  assert.deepEqual(r.targets(),['a.test','c.test'])
  assert.deepEqual(r.calls[0].body,bytes)
  assert.strictEqual(r.calls[0].body,r.calls[1].body)
})

test('usage output with the active account ID survives history, reserve routing and compaction',async t=>{
  const r=await setup(t)
  const accountId='00000000-0000-4000-8000-000000000011'
  const usage=rate(95,45,true,accountId)
  r.quota.configure({fiveHour:5,week:2})
  r.quota.update(usage)
  const history=[
    {type:'custom_tool_call',call_id:'c',name:'exec',input:'get_usage_limits()'},
    {type:'custom_tool_call_output',call_id:'c',output:[{type:'input_text',text:JSON.stringify(usage)}]},
    {type:'message',role:'user',content:'continue'}
  ]
  for(const [path,mode] of [['/responses','auto'],['/responses/compact','studio']]) {
    r.config.mode=mode
    const result=await r.request(path,{...prompt,input:[...input,...history]},{'chatgpt-account-id':accountId})
    assert.equal(result.status,200)
    const sent=r.calls.at(-1)
    assert.deepEqual(JSON.parse(sent.body).input.slice(-3),history)
    assert.equal(sent.headers['chatgpt-account-id'],undefined)
  }
  assert.deepEqual(r.targets(),['a.test','c.test'])
  assert.ok(!JSON.stringify(r.events).includes(accountId))
})

test('only built-in protocol fields are omitted, even with matching names in tool data',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  const metadata={account_id:'client-1234',identity:'public',internal_chat_message_metadata_passthrough:'example'}
  const tools=[{type:'function',name:'lookup',parameters:{type:'object',
    properties:{account_id:{type:'string'}},examples:[metadata]}},
    {type:'mcp',server_label:'fixture',headers:{'X-Client-Version':'v1'}}]
  const expected={model:prompt.model,metadata,tools,client_metadata:{account_id:'business'},
    instructions:'Explain the fields authorization, cookie and api_key. Keep account_id unchanged.',
    input:[{type:'message',role:'user',content:'text',metadata}],image:{metadata}}
  const res=await r.request('/responses',{...expected,account_id:'internal',identity:'internal',
    internal_chat_message_metadata_passthrough:{},image:{metadata,identity:'internal'},
    input:[{...expected.input[0],internal_chat_message_metadata_passthrough:{}}]})
  assert.equal(res.status,200)
  assert.deepEqual(JSON.parse(r.calls[0].body),expected)
})

test('a mid-turn switch starts each provider fresh even while Codex echoes the first state',async t=>{
  const r=await setup(t,(req,n)=>{
    const remote=success()
    remote.headers['x-codex-turn-state']='reply-'+n
    return remote
  })
  const call=async (mode,turn,state)=>{
    r.config.mode=mode
    const res=await r.request('/responses',prompt,{
      'x-codex-turn-metadata':JSON.stringify({turn_id:turn}),
      ...(state?{'x-codex-turn-state':state}:{})})
    await res.text()
    return res.headers.get('x-codex-turn-state')
  }
  const first=await call('official','turn1')
  r.quota.configure()
  r.quota.update(rate(96,40))
  const second=await call('auto','turn1',first)
  await call('auto','turn1',first)
  await call('studio','turn1',first)
  await call('north','turn1',first)
  await call('official','turn1',first)
  await call('north','turn2')
  assert.deepEqual(r.targets(),['chatgpt.com','a.test','a.test','c.test','a.test','chatgpt.com','a.test'])
  assert.deepEqual(r.calls.map(c=>c.headers['x-codex-turn-state']),
    [undefined,undefined,second,undefined,second,first,undefined])
})

test('turn state follows a site binding through settings refresh, key rotation and address changes',async t=>{
  const r=await setup(t,(_,n)=>{
    const reply=success()
    reply.headers['x-codex-turn-state']='state-'+n
    return reply
  })
  r.config.mode='north'
  const headers={'x-codex-turn-metadata':JSON.stringify({turn_id:'active-turn'})}
  await (await r.request('/responses',prompt,headers)).text()
  headers['x-codex-turn-state']='state-1'
  const rotated={...sites[0],key:'fixture-replacement'}
  for(const site of [{...sites[0]},rotated,{...rotated},{...rotated,baseUrl:'https://new.test/v1'}]) {
    r.config.providers=[site]
    await (await r.request('/responses',prompt,headers)).text()
  }
  assert.deepEqual(r.calls.map(c=>c.headers['x-codex-turn-state']),
    [undefined,'state-1',undefined,'state-3',undefined])
  assert.ok(r.calls.every(c=>JSON.parse(c.body).prompt_cache_key===prompt.prompt_cache_key))
})

test('explicit cache field errors are forwarded without changing or resending the request',async t=>{
  for(const [status,error] of [
    [422,{detail:[{type:'extra_forbidden',loc:['body','prompt_cache_key']}]}],
    [400,{error:{code:'unsupported_parameter',param:'prompt_cache_key'}}],
    [400,{error:{message:"Parameter 'prompt_cache_key' is not supported."}}],
    [500,{error:{code:'unsupported_parameter',param:'prompt_cache_key'}}],
  ]) {
    const r=await setup(t,()=>response(status,error))
    r.config.mode='north'
    const result=await r.request()
    assert.equal(result.status,status)
    assert.deepEqual(await result.json(),error)
    assert.equal(r.calls.length,1)
    assert.ok(JSON.parse(r.calls[0].body).prompt_cache_key)
  }
})

test('mode, credentials, account or quota changes cancel a not-yet-dispatched paid request',async t=>{
  for(const change of [
    r=>r.config.mode='official',
    r=>r.config.providers=[],
    r=>r.config.providers=[{...sites[0],excludeFromAuto:true},sites[2]],
    r=>r.quota.update(rate(100,20,false,'another')),
    r=>r.quota.update({login:'chatgpt'}),
    r=>r.quota.update(rate(10,20,true)),
  ]){
    let allowedAfter
    const r=await setup(t,req=>{
      assert.equal(req.allowed(),true)
      change(r)
      allowedAfter=req.allowed()
      throw Object.assign(new Error('changed'),{code:'RELAY_ROUTE_CHANGED'})
    })
    r.config.login='chatgpt'
    r.quota.update(rate(100,10))
    const res=await r.request()
    assert.equal(res.status,503)
    assert.match(await res.text(),/Settings changed/)
    assert.equal(allowedAfter,false)
    assert.equal(r.calls.length,1)
  }
})

test('switching after a paid stream starts affects only the next request',async t=>{
  let finish
  const release=new Promise(resolve=>{finish=resolve})
  const r=await setup(t,(req,n)=>{
    if(n!==1)return success()
    const stream=success()
    stream.stream=Readable.from((async function*(){
      yield Buffer.from(frame('response.output_text.delta',{delta:'first'}))
      await release
      yield Buffer.from(frame('response.completed'))
    })())
    return stream
  })
  r.config.mode='north'
  const first=await r.request()
  r.config.mode='official'
  finish()
  assert.match(await first.text(),/response.completed/)
  assert.equal((await r.request()).status,200)
  assert.deepEqual(r.targets(),['a.test','chatgpt.com'])
})

test('a pinned manual-only site receives the full history once per turn when its upstream and reported usage change',async t=>{
  let reply
  const r=await setup(t,withList(()=>reply))
  r.config.providers=modelSites()
  r.config.providers[2].excludeFromAuto=true
  const {slug}=(await (await r.models()).json()).models.at(-1)
  const tool=name=>({type:'function',name,parameters:{type:'object'}})
  const history=[
    {type:'additional_tools',role:'developer',tools:[tool('lookup')]},
    {type:'message',role:'user',content:'Read the fixture.'},
    {type:'function_call',call_id:'lookup-1',name:'lookup',arguments:'{}'},
    {type:'function_call_output',call_id:'lookup-1',output:'fixture '.repeat(72*1024)},
    {type:'configuration_update',tools:{add:[tool('compare')]}}
  ]
  for(const [via,attempts,input_tokens] of [['101','0',145000],['202','1',18]]) {
    const completed=frame('response.completed',{response:{status:'completed',usage:{input_tokens,output_tokens:2}}})
    reply=response(200,[completed],true)
    reply.headers['x-axonhub-routed-via']=via
    reply.headers['x-axonhub-fallback-attempts']=attempts
    history.push({type:'message',role:'user',content:'Check result '+attempts})
    const body={...prompt,model:slug,instructions:'Use the complete history.',
      tools:[tool('read')],tool_choice:'auto',input:history}
    const res=await r.request('/responses',zstdCompressSync(JSON.stringify(body)),{'content-encoding':'zstd'})
    assert.equal(await res.text(),completed)
    assert.equal(res.headers.get('x-axonhub-routed-via'),via)
    assert.equal(res.headers.get('x-axonhub-fallback-attempts'),attempts)
    const sent=r.calls.at(-1)
    assert.equal(sent.url,'https://c.test/v1/responses')
    assert.equal(sent.headers.authorization,'Bearer c-key')
    assert.equal(sent.headers['chatgpt-account-id'],undefined)
    assert.deepEqual(JSON.parse(sent.body),{...body,model:manual})
    history.push({type:'message',role:'assistant',content:'OK'})
  }
  assert.deepEqual(r.targets(),['chatgpt.com','c.test','c.test'])
})
