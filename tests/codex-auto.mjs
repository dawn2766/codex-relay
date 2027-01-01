// Run the installed Codex against loopback only. Exercise real retries and
// the full transcript Codex reconstructs after a delta changes destinations.
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {Readable} from 'node:stream'
import {WebSocket,WebSocketServer} from 'ws'
import {emulateDesktop,prewarm,runClient} from './codex-client.mjs'
import {createRelay} from '../src/relay.mjs'
import {Quota} from '../src/quota.mjs'
import {decode,readBody} from '../src/protocol.mjs'

const prefix='/12345678123456781234567812345678/codex'
const account='fixture-account',official='chatgpt.com'
const cfg={mode:'auto',login:'chatgpt',officialWebSocket:true,providers:['first','other'].map(id=>({
  id,webSocket:true,baseUrl:'https://'+id+'.test/v1',key:'fixture-key-'+id}))}
let now=1000,turn,thread,warmed
const quota=new Quota(()=>now)
quota.configure({fiveHour:5,week:2})
function balance(used) {
  quota.update({login:'chatgpt',accountId:account,ordinaryUsageAllowed:true,rateLimits:{limitId:'codex',
    primary:{windowDurationMins:300,usedPercent:used,resetsAt:now+1800}}})
}
balance(15)
const calls=[]
const tool={name:'fixture_auto',contentItems:[{type:'inputText',text:'result-auto'}]}
function answer(host,data,protocol) {
  calls.push({host,data,turn,protocol})
  const response={id:'resp_'+calls.length}
  const created={type:'response.created',response}
  if(turn===2 && host===official)return [created,{type:'response.failed',response:{...response,status:'failed',
    error:{code:'usage_limit_reached',resets_in_seconds:1200}}}]
  if(turn===2 && host==='first.test')return [{type:'error',status:404,error:{code:'model_not_found'}}]
  const item=calls.length===1?
    {type:'function_call',id:'fc_auto',call_id:'call_auto',name:tool.name,arguments:'{}'}:
    {type:'message',id:'msg_'+turn,role:'assistant',content:[{type:'output_text',text:'answer-'+turn}]}
  const events=[created]
  if(turn===4 || host!==official)events.push({type:'codex.rate_limits',rate_limits:{primary:{
    used_percent:host===official?96:100,window_minutes:300,reset_after_seconds:1800}}})
  const usage={input_tokens:8192,output_tokens:4,total_tokens:8196,input_tokens_details:{cached_tokens:turn*512}}
  events.push({type:'response.output_item.done',item,output_index:0},
    {type:'response.completed',response:{...response,status:'completed',output:[item],usage}})
  return events
}
const ws=new WebSocketServer({host:'127.0.0.1',port:0})
await once(ws,'listening')
ws.on('connection',(peer,req)=>{
  peer.on('error',()=>{})
  peer.on('message',bytes=>{
    const data=JSON.parse(bytes),host=req.url.slice(1)
    if(prewarm(peer,data)){warmed='resp_warm';return}
    // Drop the first continuation on the second backup. Codex should
    // retry it once with full history, including the tool result.
    if(turn===3 && calls.at(-1)?.turn!==turn){
      calls.push({host,data,turn,protocol:'ws'})
      peer.send(JSON.stringify({type:'response.created',response:{id:'ambiguous'}}))
      peer.send(JSON.stringify({type:'response.output_item.added',output_index:0,
        item:{type:'message',role:'assistant',id:'partial',content:[]}}))
      peer.send(JSON.stringify({type:'response.output_text.delta',output_index:0,content_index:0,
        item_id:'partial',delta:'partial'}),()=>peer.terminate())
      return
    }
    for(const event of answer(host,data,'ws'))peer.send(JSON.stringify(event))
  })
})
async function connect({url,headers,allowed}){
  const {hostname}=new URL(url)
  assert.ok(allowed())
  if(hostname!==official) {
    assert.equal(headers['chatgpt-account-id'],undefined)
    assert.equal(headers.authorization,'Bearer fixture-key-'+hostname.split('.')[0])
  }
  const peer=new WebSocket('ws://127.0.0.1:'+ws.address().port+'/'+hostname)
  await once(peer,'open')
  return {peer,headers:{}}
}
async function send(req) {
  const {hostname,pathname}=new URL(req.url)
  const reply=(type,text,status=200)=>({status,headers:{'content-type':type},stream:Readable.from([Buffer.from(text)])})
  if(pathname.endsWith('/models'))return reply('application/json','{"models":[]}')
  if(!pathname.endsWith('/responses'))return reply('application/json','{}',404)
  const bytes=Buffer.isBuffer(req.body)?req.body:await readBody(req.body)
  const data=JSON.parse(await decode(bytes,req.headers['content-encoding']))
  const events=answer(hostname,data,'http')
  const remote=reply('text/event-stream',events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''))
  if(hostname===official) {
    assert.equal(req.fromSocket,true)
    assert.equal(data.stream,true)
    delete remote.headers['content-type']
  }
  return remote
}
const relay=createRelay({prefix,quota,settings:()=>cfg,connect,send,authorize:async id=>quota.verified(id)})
emulateDesktop(relay)
relay.listen(0,'127.0.0.1')
await once(relay,'listening')
const endpoint='http://127.0.0.1:'+relay.address().port+prefix
const options={native:true,websockets:true}
try {
  const results=await runClient(endpoint,9,(n,id)=>{
    thread=id
    turn=n
    if(n===4){now+=65;balance(30)}
    // A higher priority station recovers, but it is now manual-only.
    // Keep the existing continuation until its own station is excluded.
    if(n===6){now+=310;balance(99);cfg.providers[0].excludeFromAuto=true}
    if(n===7){
      cfg.providers[0].excludeFromAuto=false
      cfg.providers[0].webSocket=false
      cfg.providers[1].excludeFromAuto=true
    }
    if(n===8){now+=70;balance(10)}
    if(n===9){balance(99);cfg.providers[0].excludeFromAuto=true}
  },{...options,tool})
  assert.ok(results.every(r=>r.status==='completed'))
  assert.deepEqual(calls.map(c=>c.host),[official,official,official,'first.test','other.test','other.test',
    'other.test',official,'other.test','other.test','first.test',official,official])
  assert.deepEqual(calls.map(c=>c.protocol),[...Array(10).fill('ws'),'http','ws','ws'])
  assert.deepEqual(results.map(r=>r.usage.cachedInputTokens),[512,1024,1536,2048,2560,3072,3584,4096,4608])
  for(const [i,{data,turn}] of calls.entries()) {
    assert.equal(data.prompt_cache_key,thread)
    assert.equal(data.previous_response_id,[1,2,5,9,12].includes(i)?'resp_'+i:i===0?warmed:undefined)
    if(!i || data.previous_response_id)continue
    const history=JSON.stringify(data.input)
    for(let n=1;n<=turn;n++){
      assert.ok(history.includes('user-test-'+n))
      if(n<turn)assert.ok(history.includes('answer-'+n))
    }
    assert.equal(data.input.filter(p=>p.type==='function_call' && p.call_id==='call_auto').length,1)
    assert.equal(data.input.filter(p=>p.type==='function_call_output' && p.output==='result-auto').length,1)
  }
  console.log('OK  automatic WS refusal, ordered failover, manual-only edits, reserve, recovery and HTTP history')
  console.log('OK  native retry on the same provider retains messages, tool result and cache key')
  // New chat, then return to the subscription after a WebSocket turn.
  cfg.officialWebSocket=false
  cfg.providers[1].excludeFromAuto=false
  calls.length=0
  const mixed=await runClient(endpoint,3,(n,id)=>{
    thread=id
    turn=n+9
    balance(n===2?99:10)
  },{...options,tool})
  assert.deepEqual(mixed.map(r=>r.status),['completed','completed','completed'])
  assert.deepEqual(calls.map(c=>[c.protocol,c.host]),[['http',official],['http',official],['ws','other.test'],['http',official]])
  assert.ok(calls.every(c=>c.data.prompt_cache_key===thread && !c.data.previous_response_id))
  const history=calls.at(-1).data.input
  assert.equal(history.filter(i=>i.type==='function_call_output' && i.output==='result-auto').length,1)
  assert.ok(JSON.stringify(history).includes('answer-11'))
  console.log('OK  new chat and switch back to untyped official SSE with tool history and cache key')
} finally {
  relay.closeTunnels()
  relay.close()
  relay.closeAllConnections()
  ws.close()
}
