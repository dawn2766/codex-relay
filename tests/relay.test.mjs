import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import http from 'node:http'
import {Readable} from 'node:stream'
import {zstdCompressSync} from 'node:zlib'
import {createRelay} from '../src/relay.mjs'
import {Quota,limitError} from '../src/quota.mjs'
import {parseProviders,relayBody} from '../src/protocol.mjs'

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
// Windows may allocate ephemeral ports from 1024 upward. Fetch refuses
// these ports before sending a request (WHATWG Fetch, port blocking).
const blockedPorts=new Set([1719,1720,1723,2049,3659,4045,4190,5060,5061,6000,6566,6665,6666,6667,6668,6669,6679,6697,10080])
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
  for(;;) {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    if(!blockedPorts.has(server.address().port))break
    await new Promise(resolve=>server.close(resolve))
  }
  const address='http://127.0.0.1:'+server.address().port
  t.after(()=>{server.close();server.closeAllConnections()})
  const request=(path='/responses',body=prompt,extra={})=>fetch(address+prefix+path,
    {method:'POST',headers:{...chat,...extra}, body:Buffer.isBuffer(body)?body:JSON.stringify(body)})
  const targets=()=>calls.map(r=>new URL(r.url).hostname)
  return {events,config,quota,calls,request,targets,address}
}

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
      assert.equal(req.passthrough,true)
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

test('paid payload never supplies its own instructions or replaces explicit inference settings',()=>{
  const params={parallel_tool_calls:false,temperature:0,top_p:0.9,top_logprobs:3,max_tool_calls:5,
    tool_choice:'auto',max_output_tokens:220,reasoning:{effort:'medium'},text:{verbosity:'low'}}
  const actual=JSON.parse(relayBody({...prompt,...params}))
  assert.ok(!Object.hasOwn(actual,'instructions'))
  for(const [k,v] of Object.entries(params))assert.deepEqual(actual[k],v)
  assert.equal(JSON.parse(relayBody({...prompt,instructions:''})).instructions,'')
})

test('uncertain HTTP results and malformed successes cannot cause a second paid submission',async t=>{
  for(const make of [
    ...[408,409,500,502,503,504].map(code=>()=>response(code,{error:{message:'unknown outcome'}})),
    ()=>response(200,{output:[{}]}),()=>response(204,{}),()=>response(200,['data: [DONE]\n\n'],true),
    ()=>response(200,{output:[{}],error:{code:'model_not_found'}}),
    ()=>response(200,{error:{code:'server_error'}})
  ]) {
    const r=await setup(t,make)
    r.quota.update(rate(100,20))
    const reply=await r.request()
    assert.equal(reply.status,400)
    assert.match(await reply.text(),/Delivery uncertain/)
    assert.deepEqual(r.targets(),['a.test'])
  }
})

test('validation errors stay local to one site and explicit refusals allow a new one',async t=>{
  for(const code of [400,401,402,403,404,413,422,429]) {
    const r=await setup(t,(_req,n)=>n===1?response(code,{error:{message:'invalid field'}}):success())
    r.quota.update(rate(100,20))
    await r.request()
    assert.deepEqual(r.targets(),[400,422].includes(code)?['a.test']:['a.test','c.test'])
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
  assert.equal(r.calls[1].headers.originator,undefined)
  assert.equal(r.calls[1].headers['chatgpt-account-id'],undefined)
})

test('unexpected and sensitive user agents are never reflected to a third party',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  for(const value of ['','Codex Desktop/1 (Bearer value)','Codex Desktop/1 (chatgpt-private)',
    'Codex Desktop/1 (private)','Codex Desktop/1 (alice)','Codex Desktop/1 (c-key)',
    'Codex/1 (user@example.com)','Codex Desktop/1 (sk-personal)','Codex Desktop/1 ('+'a'.repeat(600)+')']) {
    await r.request('/responses',prompt,{'user-agent':value})
    assert.equal(r.calls.at(-1).headers['user-agent'],undefined)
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

test('wrong account, missing key or nested bearer never initiates payment',async t=>{
  const r=await setup(t, success, async account=>account==='alice')
  r.config.mode='studio'
  assert.equal((await r.request('/responses',prompt,{'chatgpt-account-id':'another'})).status,400)
  assert.equal((await r.request('/responses',{...prompt,instructions:chat.authorization})).status,400)
  r.config.mode='orbit'
  assert.equal((await r.request()).status,400)
  r.config.mode='studio'
  r.config.providers=[...sites,{id:'elsewhere',baseUrl:'https://elsewhere.test/v1',key:'other-site-fixture'}]
  assert.equal((await r.request('/responses',{...prompt,instructions:'other-site-fixture'})).status,400)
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

test('third party redirects blocked, ambiguous delivery never retried',async t=>{
  const r=await setup(t,(_req,n)=>{
    if(n===1)return response(307,{location:'https://evil.test'})
    if(n===2)return success()
    throw Object.assign(new Error('unknown delivery'),{code:'ECONNRESET'})
  })
  r.quota.update(rate(100,40))
  assert.equal((await r.request()).status,200)
  assert.equal((await r.request()).status,400)
  assert.deepEqual(r.targets(),['a.test','c.test','a.test'])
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

test('official 429 -> same request on north -> next eligible site, no auth/session leakage',async t=>{
  const r=await setup(t,(_req,n)=>n===1?noQuota():n===2?
    response(400,{error:{code:'model_not_found'}}):success())
  const answer=await r.request('/responses?account=private',zstdCompressSync(JSON.stringify(prompt)),{'content-encoding':'zstd'})
  assert.deepEqual(r.targets(),hosts)
  assert.match(await answer.text(),/你好/)
  for (const [i,req] of r.calls.slice(1).entries()) {
    assert.equal(req.headers.authorization,'Bearer '+(i?'c':'a')+'-key')
    assert.doesNotMatch(req.url+JSON.stringify(req.headers)+req.body.toString(),/alice|private|cookie|chatgpt-account-id/)
    const payload=JSON.parse(req.body)
    assert.equal(payload.model,prompt.model)
    assert.equal(payload.store,false)
    assert.deepEqual(payload.input.map(x=>x.type),input.map(x=>x.type))
    assert.equal(payload.input[3].call_id,'tool1')
    assert.equal(payload.input[1].content[0].text,'earlier')
  }
  assert.equal(answer.headers.get('x-codex-turn-state'),null)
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

test('expiry, stale status and out-of-order polling return to official',()=>{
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
  assert.equal(bad.status,400)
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

test('other services, voice, Dots, and unknown models always use official',async t=>{
  const r=await setup(t)
  r.config.mode='studio'
  for(const path of ['/models','/audio/speech','/audio/transcriptions','/realtime','/hosts','/dots','/responses/stats'])
    await r.request(path)
  for (const originator of ['dots','codex-dot','speech','voice','codex_guardian','codex_cli_rs','extension']) await r.request('/responses',prompt,{originator})
  await r.request('/responses',{...prompt,model:'codex-auto-review'})
  await r.request('/responses',prompt,{'chatgpt-account-id':''})
  assert.ok(r.targets().every(h=>h==='chatgpt.com'))
})

test('separate compaction endpoint retains the full ordered context',async t=>{
  const r=await setup(t,()=>response(200,{output:[{type:'compaction',encrypted_content:'opaque'}]}))
  r.config.mode='studio'
  await r.request('/responses/compact',{model:prompt.model,input})
  assert.equal(r.calls[0].url,'https://c.test/v1/responses/compact')
  assert.equal(JSON.parse(r.calls[0].body).input.length,input.length)
})

test('untrusted origins, wrong path and incomplete linked context are denied',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  assert.equal((await fetch(r.address+'/responses')).status,404)
  assert.equal((await r.request('/responses',prompt,{origin:'https://other.test'})).status,404)
  assert.equal((await r.request('/responses',{...prompt,previous_response_id:'opaque'})).status,400)
  assert.throws(()=>relayBody({...prompt,tools:[{type:'mcp',headers:{secret:'hidden'}}]}))
  assert.throws(()=>parseProviders([{id:'http',baseUrl:'http://other.test',key:'x'}]))
  assert.throws(()=>parseProviders([{id:'bad',baseUrl:'https://a.test?a=1',key:'x'}]))
  assert.deepEqual(r.calls,[])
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
test('reordering updates the actual first choice and never mutates in-flight calls',async t=>{
  const r=await setup(t)
  r.quota.update(rate(100,20));await r.request()
  r.config.providers=[sites[2],sites[1],sites[0]]
  await r.request()
  r.config.mode='north';await r.request()
  assert.deepEqual(r.targets(),['a.test','c.test','a.test'])
})

test('an explicit context limit preserves every item on the next site and leaves short turns alone',async t=>{
  const r=await setup(t,(_req,n)=>n===1?response(400,{error:{code:'context_length_exceeded'}}):success())
  r.quota.update(rate(100,20))
  await r.request()
  const [{prompt_cache_key:a,...first},{prompt_cache_key:b,...second}]=r.calls.map(c=>JSON.parse(c.body))
  assert.notEqual(a,b)
  assert.deepEqual(first,second)
  await r.request('/responses',{...prompt,input:'short'})
  assert.deepEqual(r.targets(),['a.test','c.test','a.test'])
})
test('a late quota event in the first output chunk affects only the following request',async t=>{
  const stream=frame('response.output_text.delta',{delta:'first'})+
    frame('response.failed',{response:{error:{code:'usage_limit_reached'}}})
  const r=await setup(t,(_req,n)=>n===1?response(200,[stream],true):success())
  r.quota.update(rate(10,50,true))
  assert.equal(await (await r.request()).text(),stream)
  assert.deepEqual(r.targets(),['chatgpt.com'])
  await r.request()
  assert.deepEqual(r.targets(),['chatgpt.com','a.test'])
})

test('large completed frames are forwarded intact for a paid response',async t=>{
  const big=frame('response.completed',{response:{output:['x'.repeat(170000)],usage:{input_tokens:100,output_tokens:9}}})
  const r=await setup(t,()=>response(200,[frame('response.created'),big.slice(0,300),big.slice(300)],true))
  r.config.mode='north'
  assert.equal(await (await r.request()).text(),frame('response.created')+big)
})

test('unsent socket reset falls through to the next approved site with a safe status',async t=>{
  const r=await setup(t,(req,n)=>{
    assert.equal(req.independent,true)
    if(n===1)throw Object.assign(new Error('secret-host/secret-key'),{code:'ECONNRESET',unsent:true})
    return success()
  })
  r.quota.update(rate(100,50))
  assert.equal((await r.request()).status,200)
  assert.deepEqual(r.targets(),['a.test','c.test'])
  assert.deepEqual(r.events[0],['north','connection',0])
  assert.doesNotMatch(JSON.stringify(r.events),/secret-/)
})

test('ambiguous POST stops this turn, next turn temporarily skips the affected route',async t=>{
  const r=await setup(t,(req,n)=>{
    if(n===1)throw Object.assign(new Error('session-private'),{code:'ECONNRESET',unsent:false})
    return success()
  })
  r.quota.update(rate(100,50))
  const res=await r.request()
  assert.equal(res.status,400)
  assert.match(await res.text(),/sent: reset.*Delivery uncertain/)
  assert.deepEqual(r.targets(),['a.test'])
  assert.deepEqual(r.events[0],['north','uncertain',0])
  assert.equal((await r.request()).status,200)
  assert.deepEqual(r.targets(),['a.test','c.test'])
})

const beforeReply=()=>Object.assign(new Error('private detail'),{
  code:'ECONNRESET',unsent:false,resetBeforeReply:true})

test('first confirmed pre-response reset defers to Codex with no gateway replay, cooldown or cross-site failover',async t=>{
  for(const mode of ['auto','north']) {
    const r=await setup(t,(_req,n)=>{if(n===1)throw beforeReply();return success()})
    r.config.mode=mode
    r.quota.update(rate(100,50))
    const retry=await r.request()
    assert.equal(retry.status,502)
    assert.doesNotMatch(await retry.text(),/private detail|secret|a-key|a\.test/)
    assert.deepEqual(r.targets(),['a.test'])
    assert.deepEqual(r.events,[['north','retry',0]])
    assert.equal((await r.request()).status,200)
    assert.deepEqual(r.targets(),['a.test','a.test'])
    assert.ok(r.calls[0].body.equals(r.calls[1].body))
  }
})

test('repeated paid resets stop after one native retry even if request IDs change or are absent',async t=>{
  const r=await setup(t,()=>{throw beforeReply()})
  r.config.mode='north'
  for(const input of ['first step','tool result','following turn']) {
    const headers=input==='first step'?{}:{'x-client-request-id':'first'}
    const again=input==='tool result'?{'x-client-request-id':'changed'}:headers
    const next={...prompt,input}
    assert.equal((await r.request('/responses',next,headers)).status,502)
    const last=await r.request('/responses',next,again)
    assert.equal(last.status,400)
    assert.match(await last.text(),/已停止重试/)
  }
  assert.equal((await r.request('/responses',{...prompt,input:'another step'})).status,502)
  assert.equal(r.calls.length,7)
})

function interrupted(data,code='ECONNRESET',status=200,sse=true) {
  const result=response(status,[],sse)
  result.stream=Readable.from((async function*(){
    if (data) {
      yield Buffer.from(data.slice(0,8))
      yield Buffer.from(data.slice(8))
      await new Promise(resolve=>setTimeout(resolve,10))
    }
    throw Object.assign(new Error('private detail'),{code})
  })())
  return result
}

test('a reset at an intact SSE opening can defer to the client without replaying or cooling down the site',async t=>{
  for(const data of ['',': ping\n\n',frame('response.created')+frame('ping')+frame('response.in_progress')]) {
    const r=await setup(t,(_req,n)=>n===1?interrupted(data):success())
    r.quota.update(rate(100,50))
    const first=await r.request()
    assert.equal(first.status,502)
    assert.doesNotMatch(await first.text(),/private detail|response.created|a-key|a\.test/)
    assert.deepEqual(r.targets(),['a.test'])
    assert.deepEqual(r.events,[['north','retry',0]])
    assert.equal((await r.request()).status,200)
    assert.deepEqual(r.targets(),['a.test','a.test'])
  }
})

test('header and opening SSE resets share the same single recovery per input',async t=>{
  for(const sent of [0,1,2]) {
    const r=await setup(t,(_req,n)=>{
      if (n===sent) throw beforeReply()
      return interrupted(frame('response.created'),'ERR_STREAM_PREMATURE_CLOSE')
    })
    r.config.mode='north'
    assert.equal((await r.request()).status,502)
    const second=await r.request()
    assert.equal(second.status,400)
    assert.match(await second.text(),/已停止重试/)
    assert.deepEqual(r.targets(),['a.test','a.test'])
  }
})

test('partial frames, unfamiliar metadata, timeouts, JSON and non-200 responses cannot request a retry',async t=>{
  for(const args of [
    [frame('response.created')+'data: {"type":"response.output_text.delta"'],
    ['event: response.output_item.added\n\n'],
    [frame('response.created',{response:{error:{code:'server_error'}}})],
    [frame('response.metadata')],[frame('ping'),'ETIMEDOUT'],
    ['','ECONNRESET',200,false],['','ECONNRESET',202],['','ECONNRESET',429]
  ]) {
    const r=await setup(t,()=>interrupted(...args))
    r.quota.update(rate(100,50))
    assert.equal((await r.request()).status,400)
    assert.deepEqual(r.targets(),['a.test'])
    assert.deepEqual(r.events,[['north','uncertain',0]])
  }
})

test('native retry respects mode changes and recovery of the subscription',async t=>{
  const r=await setup(t,()=>{r.config.mode='official';throw beforeReply()})
  r.config.mode='north'
  assert.equal((await r.request()).status,400)
  const s=await setup(t,()=>{s.quota.update(rate(20,30,true));throw beforeReply()})
  s.quota.update(rate(100,50))
  assert.equal((await s.request()).status,400)
  assert.deepEqual(s.targets(),['a.test'])
  const p=await setup(t,(_req,n)=>{if(n===1)throw beforeReply();return success()})
  p.config.mode='north'
  assert.equal((await p.request()).status,502)
  p.config.mode='official'
  assert.equal((await p.request()).status,200)
  assert.deepEqual(p.targets(),['a.test','chatgpt.com'])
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

test('a lost upstream stream after text, tools or billed tokens reports one failure without replay',async t=>{
  for(const data of [
    frame('response.output_text.delta',{delta:'first'}),
    frame('response.output_item.added',{item:{type:'function_call'}}),
    frame('response.in_progress',{response:{usage:{input_tokens:9}}})
  ]) {
    const r=await setup(t,()=>interrupted(frame('response.created')+data))
    r.quota.update(rate(100,50))
    await assert.rejects(async()=>await (await r.request()).text())
    // Pipeline teardown may finish just after the client observes EOF.
    for(let i=0;i<50 && r.events.length<2;i++)await new Promise(resolve=>setTimeout(resolve,10))
    assert.deepEqual(r.targets(),['a.test'])
    assert.deepEqual(r.events,[['north','http',200],['north','connection',0]])
  }
})

test('a paid stream ending on keepalives is not success and is never replayed',async t=>{
  const r=await setup(t,()=>response(200,[frame('response.created'),': ping\n\n'],true))
  r.quota.update(rate(100,50))
  const result=await r.request()
  assert.equal(result.status,400)
  assert.match(await result.text(),/Delivery uncertain/)
  assert.deepEqual(r.targets(),['a.test'])
})

test('a growing conversation keeps its prefix and opaque cache key across switches and worker restarts',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  const tools=[{type:'function',name:'sum',parameters:{type:'object'}}]
  const start={...prompt,tools,instructions:'stable',prompt_cache_key:'do-not-forward'}
  const more={...start,input:[...input,{type:'message',role:'user',content:'another turn'}]}
  await r.request('/responses',start)
  r.config.mode='studio'
  await r.request('/responses',more)
  r.config.mode='auto'
  r.quota.update(rate(100,40))
  await r.request('/responses',zstdCompressSync(JSON.stringify(more)),{'content-encoding':'zstd'})
  const [a,b,c]=r.calls.map(call=>JSON.parse(call.body))
  assert.match(a.prompt_cache_key,/^[0-9a-f]{64}$/)
  assert.notEqual(a.prompt_cache_key,b.prompt_cache_key)
  assert.equal(a.prompt_cache_key,c.prompt_cache_key)
  assert.deepEqual(c.input.slice(0,a.input.length),a.input)
  assert.deepEqual(c.tools,a.tools)
  assert.equal(c.instructions,a.instructions)
  assert.doesNotMatch(JSON.stringify(r.events)+r.calls.map(req=>JSON.stringify(req.headers)+req.body).join(''),/do-not-forward|private|alice|thread-id|session-id/)
  const restarted=await setup(t)
  restarted.config.mode='north'
  await restarted.request('/responses',more)
  assert.deepEqual(restarted.calls[0].body,r.calls[2].body)
})

test('cache grouping isolates account, model, thread and site and never invents retention or a global key',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  const naked={...prompt,prompt_cache_key:undefined}
  await r.request('/responses',naked)
  await r.request('/responses',prompt)
  await r.request('/responses',prompt,{'chatgpt-account-id':'bob'})
  await r.request('/responses',{...prompt,model:'gpt-5.5'})
  await r.request('/responses',{...prompt,prompt_cache_key:'another-thread'})
  await r.request('/responses',naked,{'thread-id':'','session-id':''})
  const payloads=r.calls.map(c=>JSON.parse(c.body))
  const keys=payloads.map(p=>p.prompt_cache_key)
  assert.equal(keys[0],keys[1])
  assert.equal(new Set(keys.slice(1,5)).size,4)
  assert.equal(keys[5],undefined)
  assert.ok(payloads.every(p=>!p.prompt_cache_options && !p.prompt_cache_retention && p.store===false))
})

test('grouping headers carry only the same pseudonym as the cache key and only when supplied together',async t=>{
  const r=await setup(t)
  r.config.mode='north'
  const original={...prompt,image:{context_compression:'enabled',identity:'private'},
    prompt_cache_options:{mode:'explicit',retention:'12h'},prompt_cache_retention:'24h'}
  await r.request('/responses',original,{'session-id':'private','x-client-request-id':'unique-id'})
  const [native]=r.calls
  const body=JSON.parse(native.body)
  assert.deepEqual(body.image,{context_compression:'enabled'})
  assert.deepEqual(body.prompt_cache_options,{mode:'explicit'})
  assert.equal(body.prompt_cache_retention,undefined)
  assert.equal(native.headers['session-id'],body.prompt_cache_key)
  assert.equal(native.headers['thread-id'],body.prompt_cache_key)
  assert.equal(native.headers['x-client-request-id'],undefined)
  assert.match(body.prompt_cache_key,/^[a-f0-9]{64}$/)
  const naked={...prompt,prompt_cache_key:undefined}
  await r.request('/responses',naked,{'thread-id':'',session_id:'private','user-agent':'Codex private'})
  const alias=r.calls.at(-1)
  assert.equal(alias.headers.session_id,body.prompt_cache_key)
  assert.equal(alias.headers['user-agent'],undefined)
  assert.equal(alias.headers['session-id'],undefined)
  assert.equal(alias.headers['thread-id'],undefined)
  await r.request('/responses',naked,{'thread-id':''})
  const metadataOnly=r.calls.at(-1)
  assert.equal(JSON.parse(metadataOnly.body).prompt_cache_key,undefined)
  await r.request('/responses',{...naked,client_metadata:{thread_id:'private'}},{'thread-id':''})
  assert.equal(JSON.parse(r.calls.at(-1).body).prompt_cache_key,body.prompt_cache_key)
  assert.equal(r.calls.at(-1).headers['thread-id'],undefined)
  for(const req of r.calls)assert.doesNotMatch(JSON.stringify(req.headers)+req.body,/private|alice|unique-id/)
})

test('an explicit cache parameter rejection downgrades only that route and never leaks a key to compact',async t=>{
  const r=await setup(t,(req,n)=>{
    if(n===1)return response(400,{error:{code:'unsupported_parameter',param:'prompt_cache_key'}})
    if(req.url.endsWith('/compact'))return response(200,{output:[{type:'compaction'}]})
    return success()
  })
  r.config.mode='north'
  assert.equal((await r.request()).status,200)
  r.config.providers=parseProviders(r.config.providers)
  await r.request()
  await r.request('/responses',{...prompt,model:'gpt-6'})
  r.config.mode='studio'
  await r.request()
  await r.request('/responses/compact',prompt)
  assert.deepEqual(r.calls.map(c=>!!JSON.parse(c.body).prompt_cache_key),[true,false,false,true,true,false])
  assert.equal(r.calls[0].headers['thread-id'],r.calls[2].headers['thread-id'])
  assert.equal(r.calls.at(-1).headers['thread-id'],undefined)
  assert.deepEqual(r.targets(),['a.test','a.test','a.test','a.test','c.test','c.test'])
})

test('only explicit cache field errors permit one retry without the field',async t=>{
  for(const [status,error] of [
    [422,{detail:[{type:'extra_forbidden',loc:['body','prompt_cache_key']}]}],
    [400,{error:{message:"Unknown parameter: 'prompt_cache_key'."}}],
    [400,{error:{message:"Parameter 'prompt_cache_key' is not supported."}}],
  ]) {
    const r=await setup(t,()=>response(status,error))
    r.config.mode='north'
    assert.equal((await r.request()).status,400)
    assert.deepEqual(r.calls.map(c=>!!JSON.parse(c.body).prompt_cache_key),[true,false])
  }
})

test('unrelated errors and mixed validation failures never trigger a cache retry',async t=>{
  for(const [status,error] of [
    [400,{error:{code:'unsupported_parameter',param:'other',message:'unknown parameter'}}],
    [400,{error:{message:'Unsupported field: other. Allowed fields include prompt_cache_key.'}}],
    [422,{detail:[{type:'extra_forbidden',loc:['body','prompt_cache_key']},{type:'missing',loc:['body','model']}]}],
    [500,{error:{code:'unsupported_parameter',param:'prompt_cache_key'}}],
  ]) {
    const r=await setup(t,()=>response(status,error))
    r.config.mode='north'
    assert.equal((await r.request()).status,400)
    assert.equal(r.calls.length,1)
  }
})

test('a switch to official during cache negotiation prevents a second paid submission',async t=>{
  const r=await setup(t,()=>{
    r.config.mode='official'
    return response(400,{error:{code:'unsupported_parameter',param:'prompt_cache_key'}})
  })
  r.config.mode='north'
  assert.match(await (await r.request()).text(),/Settings changed/)
  assert.equal(r.calls.length,1)
})

test('mode, credentials, account or quota changes cancel a not-yet-dispatched paid request',async t=>{
  for(const change of [
    r=>r.config.mode='official',
    r=>r.config.providers=[],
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
    assert.match(await (await r.request()).text(),/Settings changed/)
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
