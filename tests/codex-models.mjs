// Use a synthetic ChatGPT workspace to exercise Codex's native model manager.
// Both the account API and the model API point to the loopback fixture.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import {Readable} from 'node:stream'
import {mkdtempSync,writeFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {fixtureEnv} from './codex-client.mjs'
import {createRelay} from '../src/relay.mjs'
import {Quota} from '../src/quota.mjs'
import {readBody,decode} from '../src/protocol.mjs'
import {WebSocket,WebSocketServer} from 'ws'

const prefix='/0123456789abcdef0123456789abcdef/codex'
const ordinary='gpt-6.3-astra',custom='vendor/code:free'
const normal={slug:ordinary,display_name:'Official',description:'Fixture',priority:1,visibility:'list',
  default_reasoning_level:'medium',supported_reasoning_levels:[{effort:'medium',description:'Standard'}],
  shell_type:'unified_exec',base_instructions:'Fixture.',supported_in_api:true,default_reasoning_summary:'none',
  support_verbosity:false,supports_reasoning_summaries:false,supports_parallel_tool_calls:true,
  truncation_policy:{mode:'tokens',limit:10000},experimental_supported_tools:[]}
const cfg={mode:'South',officialModels:[ordinary],providers:['North','South'].map(id=>({
  id,models:[ordinary,custom],baseUrl:'https://'+id.toLowerCase()+'.test/v1',key:'fixture-'+id}))}
const calls=[]
function events() {
  const response={id:'resp_'+calls.length}
  const item={type:'message',id:'msg_'+calls.length,role:'assistant',content:[{type:'output_text',text:'ok'}]}
  return [{type:'response.created',response},{type:'response.output_item.done',item,output_index:0},
    {type:'response.completed',response:{...response,status:'completed',output:[item]}}]
}
const ws=process.argv.includes('--ws')?new WebSocketServer({host:'127.0.0.1',port:0}):null
let connections=0,attempts=0
if(ws) {
  await once(ws,'listening')
  ws.on('connection',(peer,req)=>{
    connections++
    const host=req.url.slice(1)
    peer.on('error',()=>{})
    peer.on('message',bytes=>{
      const data=JSON.parse(bytes)
      assert.equal(data.type,'response.create')
      assert.equal(data.previous_response_id,calls.length===1?'resp_1':undefined)
      if(calls.length>1)assert.ok(data.input.length>calls.length)
      calls.push([host,data.model,'ws'])
      for(const event of events())peer.send(JSON.stringify(event))
    })
  })
}
async function connect({url}) {
  attempts++
  if(!ws)throw new Error('fixture: WebSocket not supported')
  const peer=new WebSocket('ws://127.0.0.1:'+ws.address().port+'/'+new URL(url).hostname)
  await once(peer,'open')
  return {peer,headers:{}}
}
const reply=(value,headers={})=>({status:200,headers:{'content-type':'application/json',...headers},
  stream:Readable.from([Buffer.from(typeof value==='string'?value:JSON.stringify(value))])})
const relay=createRelay({prefix,settings:()=>cfg,quota:new Quota(),connect,send:async req=>{
  const {hostname,pathname}=new URL(req.url)
  if(pathname.endsWith('/accounts/check'))
    return reply({accounts:{test:{account:{account_id:'test',plan_type:'plus'}}},account_ordering:['test']})
  if(pathname.endsWith('/models'))return reply({models:[normal]},{etag:'"official"'})
  if(!pathname.endsWith('/responses'))return {...reply({}),status:404}
  const raw=Buffer.isBuffer(req.body)?req.body:await readBody(req.body)
  const payload=JSON.parse(await decode(raw,req.headers['content-encoding']))
  calls.push([hostname,payload.model,req.headers['x-codex-routing-hint']])
  return reply(events().map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''),
    {'content-type':'text/event-stream'})
}})
relay.listen(0,'127.0.0.1')
await once(relay,'listening')
const url='http://127.0.0.1:'+relay.address().port+prefix
const parent=realpathSync(tmpdir()),dir=mkdtempSync(join(parent,'codexrelay-picker-'))
let proc
try {
  writeFileSync(join(dir,'config.toml'),'openai_base_url="'+url+'"\nchatgpt_base_url="'+url+'"\n'+
    'analytics.enabled=false\ncli_auth_credentials_store="file"\n')
  const iat=Math.floor(Date.now()/1000)
  const dummy='x.'+Buffer.from(JSON.stringify({iat,exp:iat+3600,email:'test@example.org',
    'https://api.openai.com/auth':{chatgpt_account_id:'test',chatgpt_plan_type:'plus',chatgpt_user_id:'test'}})).toString('base64url')+'.y'
  writeFileSync(join(dir,'auth.json'),JSON.stringify({auth_mode:'chatgpt',last_refresh:new Date(),
    tokens:{access_token:dummy,id_token:dummy,account_id:'test',refresh_token:'fixture'}}))
  proc=spawn(process.env.CODEX_APP_RUNTIME_CLI_PATH||'codex',['app-server','--stdio'],{
    env:{...fixtureEnv(dir),CODEX_INTERNAL_ORIGINATOR_OVERRIDE:'Codex Desktop'},cwd:dir,
    windowsHide:true,timeout:30000,stdio:['pipe','pipe','ignore']})
  const rpc=(method,id,params)=>proc.stdin.write(JSON.stringify({method,id,params})+'\n')
  rpc('initialize',1,{clientInfo:{name:'Codex Desktop',title:'Relay fixture',version:'1.0.0'},capabilities:{experimentalApi:true}})
  let threadId,models,step=0,refreshed=false
  const ask=()=>rpc('turn/start',10+step,{threadId,model:models[step],input:[{type:'text',text:'test'}]})
  for await(const line of createInterface({input:proc.stdout})) {
    const {id,method,params,result,error}=JSON.parse(line)
    if(error)throw Error('RPC '+id+' failed: '+error.code)
    if(id===1){rpc('initialized');rpc('model/list',2,{})}
    if(id===2) {
      const list=result.data
      assert.deepEqual(list.map(m=>m.displayName),['Official','官方 · '+ordinary,'North · '+ordinary,'North · '+custom,
        'South · '+ordinary,'South · '+custom])
      assert.deepEqual(list.filter(m=>m.isDefault).map(m=>m.id),[ordinary])
      models=[list[3].id,list[3].id,list[5].id,list[2].id,list[1].id,ordinary,ordinary]
      rpc('thread/start',3,{model:models[0],cwd:dir,ephemeral:true,approvalPolicy:'never',sandbox:'read-only'})
    }
    if(id===3){threadId=result.thread.id;ask()}
    if(method==='turn/completed' && params.threadId===threadId) {
      assert.equal(params.turn.status,'completed')
      step++
      if(step===6){cfg.mode='official';cfg.providers=[];cfg.officialModels=[]}
      if(step<models.length)ask()
      else rpc('model/list',4,{})
    }
    if(id===4) {
      assert.deepEqual(result.data.map(m=>m.id),[ordinary])
      refreshed=true
      break
    }
  }
  assert.ok(refreshed)
  assert.deepEqual(calls,[['north.test',custom],['north.test',custom],['south.test',custom],['north.test',ordinary],
    ['chatgpt.com',ordinary],['south.test',ordinary],['chatgpt.com',ordinary]]
    .map(([site,model],i)=>[site,model,ws && i<5?'ws':'model='+model]))
  if(ws)assert.equal(connections,4)
  else assert.equal(attempts,1,'Codex should fall back to HTTP on a rejected handshake')
  if(ws)console.log('OK  WebSocket reuse, model changes, fresh history and return to HTTP')
  console.log('OK  native model/list, same-ID sites, manual ID, explicit subscription, pinned default and live removal')
} finally {
  if(proc?.pid && proc.exitCode===null && proc.signalCode===null) {
    const stopped=once(proc,'exit')
    proc.kill()
    await stopped
  }
  relay.closeTunnels()
  relay.close()
  ws?.close()
  relay.closeAllConnections()
  const target=realpathSync(dir)
  if(dirname(target)===parent && /^codexrelay-picker-[a-zA-Z0-9]{6}$/.test(basename(target)))
    rmSync(target,{recursive:true,maxRetries:4,retryDelay:250})
}
