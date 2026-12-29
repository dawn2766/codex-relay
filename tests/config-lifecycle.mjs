// Loopback-only upstreams exercise base URL changes and switching native
// providers in an isolated CODEX_HOME. Both API identities are synthetic.
import http from 'node:http'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {tmpdir} from 'node:os'
import {mkdtempSync,writeFileSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {basename,dirname,join} from 'node:path'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {decode,readBody} from '../src/protocol.mjs'
import {fixtureEnv} from './codex-client.mjs'

const dir=mkdtempSync(join(tmpdir(),'codexrelay-check-'))
const calls=[]
const models=[]
const httpd=http.createServer(async(req,res)=>{
  const raw=await readBody(req)
  if (req.url.includes('/models')) {
    res.setHeader('content-type','application/json')
    return res.end('{"models":[]}')
  }
  if (!req.url.endsWith('/responses')) {res.writeHead(404);res.end();return}
  const payload=JSON.parse(await decode(raw,req.headers['content-encoding']))
  models.push(payload.model)
  assert.equal(req.headers.authorization,req.url.startsWith('/native/')?'Bearer fixture-native':'Bearer local-dummy')
  const n=calls.length+1
  calls.push({route:req.url,previous:JSON.stringify(payload.input).includes('mock-reply-1')})
  res.writeHead(200,{'content-type':'text/event-stream'})
  const item={type:'message',id:'msg_'+n,role:'assistant',content:[{type:'output_text',text:'mock-reply-'+n}]}
  const response={id:'resp_'+n}
  for(const e of [{type:'response.created',response},{type:'response.output_item.done',item,output_index:0},
    {type:'response.completed',response:{...response,output:[item],status:'completed'}}])
    res.write('event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n')
  res.end()
})
httpd.on('upgrade',(req,socket)=>socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'))
httpd.listen(0,'127.0.0.1')
await once(httpd,'listening')
const url='http://127.0.0.1:'+httpd.address().port
const config=join(dir,'config.toml')
writeFileSync(config,'openai_base_url = "'+url+'/before"\nanalytics.enabled=false\nthread_unload_delay_secs = 1\ncli_auth_credentials_store = "file"\n'+
  '[model_providers.native]\nname = "Native"\nbase_url = "'+url+'/native"\nwire_api = "responses"\nenv_key = "RELAY_FIXTURE_API_KEY"\n')
writeFileSync(join(dir,'auth.json'),JSON.stringify({OPENAI_API_KEY:'local-dummy'}))
const env=fixtureEnv(dir)
const launch=()=>spawn(process.env.CODEX_APP_RUNTIME_CLI_PATH||'codex',['app-server','--stdio'],
  {env,cwd:dir,windowsHide:true,timeout:50000,stdio:['pipe','pipe','ignore']})
let proc=launch()
const rpc=(method,id,params)=>proc.stdin.write(JSON.stringify({method,id,params})+'\n')
const initialize=()=>rpc('initialize',1,{clientInfo:{name:'codex_relay_test',title:'Relay check',version:'1.0.0'},capabilities:{experimentalApi:true}})
const start={model:'gpt-6.3-astra',cwd:dir,approvalPolicy:'never',sandbox:'read-only'}
const ask=id=>rpc('turn/start',20+calls.length,{threadId:id,input:[{type:'text',text:'test'}]})
let threadId,nativeId,providerChanged=false,resumeStatus
async function stop() {
  if(proc.exitCode!==null || proc.signalCode!==null)return
  const stopped=once(proc,'exit')
  proc.stdin.end()
  const timer=setTimeout(()=>proc.kill(),2000)
  try {await stopped}finally{clearTimeout(timer)}
}
// Replay the same saved thread with the endpoint set on opposite sides of
// thread/resume. Both destinations are on our loopback HTTP fixture.
async function restart(early) {
  await stop()
  const source=readFileSync(config,'utf8').replace(url+'/relay',url+'/after')
  const ready=source.replace(url+'/after',url+'/relay')
  assert.ok(ready.includes(url+'/relay'))
  writeFileSync(config,early?ready:source)
  const count=calls.length
  proc=launch()
  initialize()
  for await(const line of createInterface({input:proc.stdout})) {
    const {id,method,params,result,error}=JSON.parse(line)
    if(error)throw Error('Restart RPC '+id+' failed: '+error.code)
    if(id===1){rpc('initialized');rpc('thread/resume',2,{threadId})}
    if(id===2) {
      assert.equal(result.thread.id,threadId)
      if(!early)writeFileSync(config,ready)
      ask(threadId)
    }
    if(method==='turn/completed' && params.threadId===threadId) {
      assert.equal(params.turn.status,'completed')
      assert.deepEqual(calls.slice(count),[{route:early?'/relay/responses':'/after/responses',previous:true}])
      console.log('OK  restored thread with history, endpoint ready '+(early?'before':'after')+' resume:',calls[count].route)
      return
    }
  }
  throw Error('No completed turn after restart')
}
// No Relay in this test. A catalog entry can label a site, but both the
// endpoint and authorization follow the selected thread provider.
async function nativeCatalog() {
  await stop()
  const catalog=join(dir,'catalog.json'),slug='native/vendor-id',label='Native · vendor-id'
  const model={slug,display_name:label,description:'Catalog test',visibility:'list',priority:1,
    shell_type:'unified_exec',base_instructions:'Test',supported_in_api:true,default_reasoning_summary:'none',
    supported_reasoning_levels:[],support_verbosity:false,supports_reasoning_summaries:false,
    supports_parallel_tool_calls:true,truncation_policy:{mode:'tokens',limit:10000},experimental_supported_tools:[],
    model_provider:'native',modelProvider:'native',provider:'native',base_url:url+'/native'}
  writeFileSync(catalog,JSON.stringify({models:[model]}))
  writeFileSync(config,'model_catalog_json='+JSON.stringify(catalog)+'\n'+
    readFileSync(config,'utf8').replace(url+'/relay',url+'/after'))
  const count=calls.length
  proc=launch()
  initialize()
  for await(const line of createInterface({input:proc.stdout})) {
    const {id,method,params,result,error}=JSON.parse(line)
    if(error)throw Error('Catalog RPC '+id+' failed: '+error.code)
    if(id===1){rpc('initialized');rpc('model/list',2,{})}
    if(id===2 || id===3){
      const item=result.data.find(m=>m.id===slug)
      assert.equal(item?.displayName,label)
      assert.equal(item.modelProvider,undefined)
      if(id===2)rpc('model/list',3,{modelProvider:'native'})
      else rpc('thread/start',4,{...start,ephemeral:true})
    }
    if(id===4 || id===5) {
      assert.equal(result.modelProvider,id===4?'openai':'native')
      rpc('turn/start',id+10,{threadId:result.thread.id,model:slug,modelProvider:'native',input:[{type:'text',text:'test'}]})
    }
    if(method==='turn/completed') {
      assert.equal(params.turn.status,'completed')
      if(calls.length===count+1)rpc('thread/start',5,{...start,model:slug,modelProvider:'native',ephemeral:true})
      else break
    }
  }
  assert.deepEqual(calls.slice(count).map(c=>c.route),['/after/responses','/native/responses'])
  assert.deepEqual(models.slice(count),[slug,slug])
  console.log('OK  native catalog labels and provider-prefixed IDs do not route a turn, thread/start selects the endpoint')
}
try {
  initialize()
  for await (const line of createInterface({input:proc.stdout})) {
    const {id,method,params,result,error}=JSON.parse(line)
    if(id===8) {
      resumeStatus=error?.data?.type??result?.thread?.modelProvider
      console.log('Old thread resume after changing the default:',resumeStatus,error?.code??'')
      if(error)break
      ask(threadId)
    }
    if(id===25 && error?.data?.type==='modelProviderMismatch') {
      resumeStatus=error.data.type
      break
    }
    if(error) throw new Error('RPC '+id+' failed: '+error.code)
    if(id===1){rpc('initialized');rpc('thread/start',2,start)}
    if(id===2){threadId=result.thread.id;ask(threadId)}
    if(id===3)ask(result.thread.id)
    if(id===4){assert.equal(result.thread.id,threadId);ask(threadId)}
    if(id===6) {
      assert.equal(result.thread.modelProvider,'native')
      nativeId=result.thread.id
      ask(nativeId)
    }
    if(id===9 || id===10) {
      const text=readFileSync(config,'utf8')
      assert.ok(text.includes('RELAY_FIXTURE_API_KEY') && text.includes(url+'/after'))
      if(id===9)rpc('thread/start',6,start)
      else ask(nativeId)
    }
    if(id===11) {
      assert.equal(result.thread.modelProvider,'openai')
      ask(result.thread.id)
    }
    if(method==='thread/closed' && params.threadId===threadId)
      rpc('thread/resume',providerChanged?8:4,{threadId})
    if(method==='turn/completed') {
      assert.equal(params.turn.status,'completed')
      if(calls.length===1) {
        writeFileSync(config,readFileSync(config,'utf8').replace('/before','/after'))
        await delay(2200)
        ask(threadId)
      } else if(calls.length===2)rpc('thread/start',3,start)
      else if(calls.length===3)rpc('thread/unsubscribe',5,{threadId})
      else if(calls.length===4) {
        providerChanged=true
        rpc('modelProvider/default/set',9,{providerId:'native'})
      }
      else if(calls.length===5)rpc('thread/unsubscribe',7,{threadId})
      else if(calls.length===6)rpc('modelProvider/default/set',10,{providerId:'openai'})
      else if(calls.length===7)rpc('thread/start',11,start)
      else if(calls.length===8)break
      else throw new Error('Unexpected inference')
    }
  }
  console.table(calls)
  assert.deepEqual(calls[1],{route:'/before/responses',previous:true})
  assert.equal(calls[2]?.route,'/after/responses')
  assert.deepEqual(calls[3],{route:'/after/responses',previous:true})
  assert.deepEqual(calls[4],{route:'/native/responses',previous:false})
  assert.ok(['modelProviderMismatch','openai'].includes(resumeStatus))
  if(resumeStatus==='openai') {
    assert.deepEqual(calls[5],{route:'/after/responses',previous:true})
    assert.equal(calls[6].route,'/native/responses')
    assert.equal(calls[7].route,'/after/responses')
    await restart(false)
    await restart(true)
  }
  await nativeCatalog()
} finally {
  await stop()
  httpd.close()
  httpd.closeAllConnections()
  const target=realpathSync(dir)
  if(dirname(target)===realpathSync(tmpdir()) && /^codexrelay-check-[a-zA-Z0-9]{6}$/.test(basename(target)))
    rmSync(target,{recursive:true,maxRetries:4,retryDelay:200})
}
