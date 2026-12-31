// Use a synthetic ChatGPT workspace to exercise Codex's native model manager.
// Both the account API and the model API point to the loopback fixture.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import {Readable} from 'node:stream'
import {copyFileSync,existsSync,mkdtempSync,readFileSync,writeFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {fixtureEnv} from './codex-client.mjs'
import {createRelay} from '../src/relay.mjs'
import {Quota,readLimits,subscriptionAuth} from '../src/quota.mjs'
import {readBody,decode} from '../src/protocol.mjs'
import {WebSocket,WebSocketServer} from 'ws'

const prefix='/0123456789abcdef0123456789abcdef/codex'
const ordinary='gpt-6.3-astra',custom='vendor/code:free'
const normal={slug:ordinary,display_name:'Official',description:'Fixture',priority:1,visibility:'list',
  default_reasoning_level:'medium',supported_reasoning_levels:[{effort:'medium',description:'Standard'}],
  shell_type:'unified_exec',base_instructions:'Fixture.',supported_in_api:true,default_reasoning_summary:'none',
  support_verbosity:false,supports_reasoning_summaries:false,supports_parallel_tool_calls:true,
  truncation_policy:{mode:'tokens',limit:10000},experimental_supported_tools:[]}
const cfg={mode:'South',officialWebSocket:true,officialModels:[ordinary],providers:['North','South'].map(id=>({
  id,webSocket:true,models:[ordinary,custom],baseUrl:'https://'+id.toLowerCase()+'.test/v1',key:'fixture-'+id}))}
const calls=[],payloads=[]
const tool={type:'function',name:'picker_test',description:'Fixture',inputSchema:{type:'object',properties:{}}}
const toolOutput='history-tool-result'
function events() {
  const response={id:'resp_'+calls.length}
  const item=calls.length===1?
    {type:'function_call',id:'fc_picker',call_id:'call_picker',name:tool.name,arguments:'{}'}:
    {type:'message',id:'msg_'+calls.length,role:'assistant',content:[{type:'output_text',text:'reply-'+(calls.length-1)}]}
  const usage={input_tokens:8192,output_tokens:10,total_tokens:8202,
    input_tokens_details:{cached_tokens:512*(calls.length-1),cache_write_tokens:128}}
  return [{type:'response.created',response},{type:'response.output_item.done',item,output_index:0},
    {type:'response.completed',response:{...response,status:'completed',output:[item],usage}}]
}

function checkHistory(thread) {
  const expected=[]
  for(const [i,body] of payloads.entries()) {
    assert.equal(body.prompt_cache_key,thread,'original cache key on request '+i)
    const delta=ws && i===1
    assert.equal(body.previous_response_id,delta?'resp_'+i:undefined)
    if(i===1)expected.push('call_picker',toolOutput)
    else {
      if(i>1)expected.push('reply-'+(i-1))
      expected.push('question-'+(i||1))
    }
    const seen=body.input.flatMap(item=>{
      if(item.type==='function_call')return [item.call_id]
      if(item.type==='function_call_output') {
        assert.equal(item.call_id,'call_picker')
        return [item.output]
      }
      return (item.content??[]).map(part=>part.text).filter(s=>/^(question|reply)-\d+$/.test(s))
    })
    assert.deepEqual(seen,delta?expected.slice(-1):expected,'conversation history on request '+i)
    if(i>0 && i<=3) {
      assert.deepEqual(body.tools,payloads[0].tools)
      assert.equal(body.instructions,payloads[0].instructions)
      if(!delta)assert.deepEqual(body.input.slice(0,payloads[0].input.length),payloads[0].input)
    }
  }
}
const ws=process.argv.includes('--ws')?new WebSocketServer({host:'127.0.0.1',port:0}):null
// The native picker should hide the legacy direct alias on delegated sites.
if(!ws)cfg.providers[1].compactTarget='compact'
let connections=0,expired=false
const attempts=[]
if(ws) {
  await once(ws,'listening')
  ws.on('connection',(peer,req)=>{
    let used=false
    const host=req.url.slice(1)
    peer.on('error',()=>{})
    peer.on('message',bytes=>{
      const data=JSON.parse(bytes)
      assert.equal(data.type,'response.create')
      assert.notEqual(data.generate,false,'no speculative generation on a paid site')
      if(!used){connections++;used=true}
      // The provider lost its in-memory continuation. Only Codex has the
      // full transcript. It must reconnect with user, assistant and tool
      // history in order, without issuing the tool call a second time.
      if(calls.length===2 && !expired) {
        assert.equal(data.previous_response_id,'resp_2')
        expired=true
        peer.send(JSON.stringify({type:'error',status:400,error:{type:'invalid_request_error',
          code:'previous_response_not_found',message:'Previous response not found',param:'previous_response_id'}}))
        return
      }
      payloads.push(data)
      calls.push([host,data.model,'ws'])
      for(const event of events())peer.send(JSON.stringify(event))
    })
  })
}
async function connect({url}) {
  attempts.push(new URL(url).hostname)
  if(!ws || cfg.mode==='auto')throw new Error('fixture: WebSocket not supported')
  const peer=new WebSocket('ws://127.0.0.1:'+ws.address().port+'/'+new URL(url).hostname)
  await once(peer,'open')
  return {peer,headers:{}}
}
const reply=(value,headers={})=>({status:200,headers:{'content-type':'application/json',...headers},
  stream:Readable.from([Buffer.from(typeof value==='string'?value:JSON.stringify(value))])})
const listings=[]
const relay=createRelay({prefix,settings:()=>cfg,quota:new Quota(),connect,send:async req=>{
  const {hostname,pathname}=new URL(req.url)
  if(pathname.endsWith('/accounts/check')) {
    const account={account_id:'test',plan_type:'plus',workspace_backend_origin:'https://127.0.0.1',
      account_routing_override:'NO_CONSTRAINT'}
    return reply({accounts:{test:{account}},account_ordering:['test']})
  }
  if(pathname.endsWith('/usage'))return reply({plan_type:'plus',rate_limit:{allowed:true,limit_reached:false,
    primary_window:{used_percent:17,limit_window_seconds:18000,reset_after_seconds:300,reset_at:Math.floor(Date.now()/1000)+300}}})
  if(pathname.endsWith('/models')){
    listings.push(req.headers.originator)
    const etag=!ws && req.headers.originator==='other-client'?'"other"':'"official"'
    return reply({models:[normal]},{etag})
  }
  if(!pathname.endsWith('/responses'))return {...reply({}),status:404}
  const raw=Buffer.isBuffer(req.body)?req.body:await readBody(req.body)
  const payload=JSON.parse(await decode(raw,req.headers['content-encoding']))
  payloads.push(payload)
  calls.push([hostname,payload.model,req.headers['x-codex-routing-hint']])
  return reply(events().map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''),
    {'content-type':'text/event-stream'})
}})
relay.listen(0,'127.0.0.1')
await once(relay,'listening')
const url='http://127.0.0.1:'+relay.address().port+prefix
const parent=realpathSync(tmpdir()),dir=mkdtempSync(join(parent,'codexrelay-picker-'))
const executable=process.env.CODEX_APP_RUNTIME_CLI_PATH||'codex'
function launch(name,home=dir) {
  const env=fixtureEnv(home)
  // Prefetch can precede initialize. Pin distinct origins for the ETag test.
  if(!ws)env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE=name
  const proc=spawn(executable,['app-server','--stdio'],{env,cwd:home,
    windowsHide:true,timeout:30000,stdio:['pipe','pipe','ignore']})
  const rpc=(method,id,params)=>proc.stdin.write(JSON.stringify({method,id,params})+'\n')
  rpc('initialize',1,{clientInfo:{name,title:'Relay fixture',version:'1.0.0'},capabilities:{experimentalApi:true}})
  return {proc,rpc}
}
async function stop(proc) {
  if(!proc?.pid || proc.exitCode!==null || proc.signalCode!==null)return
  const stopped=once(proc,'exit')
  proc.kill()
  await stopped
}

async function refreshFromOtherClient() {
  // Share Desktop's cache in the WebSocket run. A fresh HTTP client must
  // fetch its own list even if model/list beats the startup prefetch.
  const home=ws?dir:mkdtempSync(join(dir,'other-'))
  if(!ws)for(const file of ['auth.json','config.toml'])copyFileSync(join(dir,file),join(home,file))
  const {proc,rpc}=launch('other-client',home)
  try {
    for await(const line of createInterface({input:proc.stdout})) {
      const {id,error,result}=JSON.parse(line)
      assert.ifError(error)
      if(id===1){rpc('initialized');rpc('model/list',2,{})}
      if(id===2)return result.data.map(m=>m.id)
    }
  } finally {await stop(proc)}
}
let proc
try {
  writeFileSync(join(dir,'config.toml'),'openai_base_url="'+url+'"\nchatgpt_base_url="'+url+'"\n'+
    'analytics.enabled=false\ncli_auth_credentials_store="file"\n')
  const iat=Math.floor(Date.now()/1000)
  const dummy='x.'+Buffer.from(JSON.stringify({iat,exp:iat+3600,email:'test@example.org',
    'https://api.openai.com/auth':{chatgpt_account_id:'test',chatgpt_plan_type:'plus',chatgpt_user_id:'test'}})).toString('base64url')+'.y'
  writeFileSync(join(dir,'auth.json'),JSON.stringify({auth_mode:'chatgpt',last_refresh:new Date(),
    tokens:{access_token:dummy,id_token:dummy,account_id:'test',refresh_token:'fixture'}}))
  // Both helpers must work without requesting or caching the picker.
  const env=process.env
  try {
    process.env=fixtureEnv(dir)
    const usage=await readLimits(executable)
    assert.equal(usage.accountId,'test')
    assert.equal(usage.rateLimits.primary.usedPercent,17)
    assert.deepEqual(await subscriptionAuth(executable),{login:'chatgpt',accountId:'test',token:dummy})
  } finally {process.env=env}
  assert.equal(listings.length,0)
  assert.equal(existsSync(join(dir,'models_cache.json')),false)
  const desktop=launch('Codex Desktop')
  proc=desktop.proc
  const {rpc}=desktop
  let threadId,models,usage,step=0,toolCalls=0,refreshed=false
  const ask=()=>rpc('turn/start',10+step,{threadId,model:models[step],input:[{type:'text',text:'question-'+(step+1)}]})
  for await(const line of createInterface({input:proc.stdout})) {
    const {id,method,params,result,error}=JSON.parse(line)
    if(error)throw Error('RPC '+id+' failed: '+error.code)
    if(method==='warning')assert.doesNotMatch(params.message,/model metadata/i)
    if(id===1){rpc('initialized');rpc('model/list',2,{})}
    if(id===2 || id===5) {
      const list=result.data
      const suffix=ws?'':'（委托压缩）'
      assert.deepEqual(list.map(m=>m.displayName),['Official','官方 · '+ordinary,'North · '+ordinary,'North · '+custom,
        'South · '+ordinary+suffix,'South · '+custom+suffix])
      assert.deepEqual(list.filter(m=>m.isDefault).map(m=>m.id),[ordinary])
      if(id===2) {
        const before=listings.length
        assert.deepEqual(await refreshFromOtherClient(),list.map(m=>m.id))
        // In a shared home, model/list can read the fresh catalog before startup prefetch.
        if(ws && listings.length===before) {
          const cache=JSON.parse(readFileSync(join(dir,'models_cache.json'),'utf8'))
          assert.ok(cache.etag)
          assert.deepEqual(cache.models.map(m=>m.slug),list.map(m=>m.id))
        } else if(!ws) {
          assert.ok(listings.length>before)
          assert.deepEqual([...new Set(listings)],['Codex Desktop','other-client'])
        }
        rpc('model/list',5,{})
        continue
      }
      // A startup prefetch can race model/list. Count only subsequent turns.
      listings.length=0
      models=[list[3].id,list[3].id,list[3].id,list[5].id,list[2].id,list[1].id,ordinary,ordinary]
      rpc('thread/start',3,{model:models[0],cwd:dir,ephemeral:true,dynamicTools:[tool],approvalPolicy:'never',sandbox:'read-only'})
    }
    if(id===3){
      threadId=result.thread.id
      // Give the native client time to attempt a speculative warmup.
      if(ws)await new Promise(resolve=>setTimeout(resolve,300))
      ask()
    }
    if(method==='item/tool/call') {
      toolCalls++
      assert.equal(params.tool,tool.name)
      proc.stdin.write(JSON.stringify({id,result:{success:true,contentItems:[{type:'inputText',text:toolOutput}]}})+'\n')
    }
    if(method==='thread/tokenUsage/updated' && params.threadId===threadId)usage=params.tokenUsage.last
    if(method==='turn/completed' && params.threadId===threadId) {
      assert.equal(params.turn.status,'completed')
      step++
      assert.equal(usage?.cachedInputTokens,512*step)
      assert.equal(usage?.cacheWriteInputTokens,128)
      if(step===2)relay.closeIdleModels()
      // Keep the ordinary model selected but change the destination. The
      // old pinned socket must close before Codex retries with full input.
      if(step===7){
        assert.deepEqual(listings,[],'unrelated ETags must not refresh the catalog on unchanged turns')
        cfg.mode='auto';cfg.providers=[];cfg.officialModels=[]
        // A refresh in the other cache must not consume Desktop's removal hint.
        if(!ws)assert.deepEqual(await refreshFromOtherClient(),[ordinary])
      }
      if(step<models.length)ask()
      else rpc('model/list',4,{})
    }
    if(id===4) {
      assert.deepEqual(result.data.map(m=>m.id),[ordinary])
      if(!ws)assert.deepEqual([...new Set(listings)],['other-client','Codex Desktop'])
      refreshed=true
      break
    }
  }
  assert.ok(refreshed)
  assert.equal(toolCalls,1)
  checkHistory(threadId)
  assert.deepEqual(calls,[...Array(4).fill(['north.test',custom]),['south.test',custom],['north.test',ordinary],
    ['chatgpt.com',ordinary],['south.test',ordinary],['chatgpt.com',ordinary]]
    .map(([site,model],i)=>[site,model,ws && i<8?'ws':'model='+model]))
  if(ws)assert.equal(connections,7)
  else assert.deepEqual(attempts.sort(),['chatgpt.com','north.test','south.test'],'one failed handshake per provider')
  if(ws)console.log('OK  WebSocket reuse, model changes, fixed site and full HTTP history on return to auto')
  console.log('OK  native cache key, usage, prefix, ordered tool and message history across reconnect and provider changes')
  console.log('OK  native model/list, same-ID sites, manual ID, explicit subscription, pinned default and live removal')
} finally {
  await stop(proc)
  relay.closeTunnels()
  relay.close()
  ws?.close()
  relay.closeAllConnections()
  const target=realpathSync(dir)
  if(dirname(target)===parent && /^codexrelay-picker-[a-zA-Z0-9]{6}$/.test(basename(target)))
    rmSync(target,{recursive:true,maxRetries:4,retryDelay:250})
}
