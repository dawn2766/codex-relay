// Exercise the real Codex retry loop. Both the HTTP and WS providers are
// local fixtures. Only the second user turn receives the owner refusal.
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {Readable} from 'node:stream'
import {WebSocket,WebSocketServer} from 'ws'
import {createRelay} from '../src/relay.mjs'
import {Quota} from '../src/quota.mjs'
import {emulateDesktop,runClient} from './codex-client.mjs'

const prefix='/12345678123456781234567812345678/codex'
const agent={type:'agent_message',id:'amsg_fixture',author:'worker',recipient:'root',content:[
  {type:'input_text',text:'visible result'},{type:'encrypted_content',encrypted_content:'opaque-agent'}]}
const tool={name:'fixture_owner',contentItems:[{type:'inputText',text:'tool-result'}]}
const call={type:'function_call',name:tool.name,id:'fc_fixture',call_id:'call_fixture',arguments:'{}',encrypted_content:'opaque-tool'}
const reasoning={type:'reasoning',id:'rs_fixture',summary:[{type:'summary_text',text:'summary'}],encrypted_content:'opaque-reasoning'}
const error={type:'invalid_request_error',code:'encrypted_agent_recovery_owner_unavailable',
  message:'The proven encrypted agent owner is currently unavailable. Preserve this task and context.'}
const reply=(status,content,text)=>({status,headers:{'content-type':content},stream:Readable.from([Buffer.from(text)])})

async function check(webSocket) {
  const site={id:'first',baseUrl:'https://first.test/v1',key:'fixture-first',webSocket}
  const cfg={mode:site.id,login:'chatgpt',providers:[site]}
  const calls=[],fullTimes=[]
  let thread,turn,full=0,attempts=0
  function answer(data) {
    calls.push(data)
    const n=calls.length
    if(turn===2 && !data.previous_response_id)fullTimes.push(performance.now())
    if(turn===2 && (data.previous_response_id || ++full<=2))return
    const message={type:'message',role:'assistant',id:'msg_'+n,content:[{type:'output_text',text:'answer-'+turn}]}
    const output=n===1?[call]:turn===1?[agent,reasoning,message]:[message]
    const response={id:'resp_'+n}
    const usage={input_tokens:8192,output_tokens:20,total_tokens:8212,input_tokens_details:{cached_tokens:turn*1024}}
    return [{type:'response.created',response},...output.map((item,output_index)=>({type:'response.output_item.done',item,output_index})),
      {type:'response.completed',response:{...response,status:'completed',output,usage}}]
  }
  const ws=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(ws,'listening')
  ws.on('connection',peer=>{
    peer.on('error',()=>{})
    peer.on('message',bytes=>{
      const events=answer(JSON.parse(bytes))
      for(const event of events??[{type:'error',status:409,error}])peer.send(JSON.stringify(event))
    })
  })
  async function connect({url}) {
    assert.equal(url,site.baseUrl+'/responses')
    const peer=new WebSocket('ws://127.0.0.1:'+ws.address().port)
    await once(peer,'open')
    return {peer,headers:{}}
  }
  async function send({url,body}) {
    if(url.endsWith('/models'))return reply(200,'application/json','{"models":[]}')
    assert.equal(url,site.baseUrl+'/responses')
    const events=answer(JSON.parse(body))
    if(!events)return reply(409,'application/json',JSON.stringify({error}))
    return reply(200,'text/event-stream',events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''))
  }
  const quota=new Quota()
  quota.identify('fixture-account')
  const relay=createRelay({prefix,settings:()=>cfg,quota,connect,send})
  emulateDesktop(relay)
  relay.on('request',req=>{if(turn===2 && req.method==='POST' && req.url.endsWith('/responses'))attempts++})
  relay.on('upgrade',()=>{if(turn===2)attempts++})
  relay.listen(0,'127.0.0.1')
  await once(relay,'listening')
  try {
    const results=await runClient('http://127.0.0.1:'+relay.address().port+prefix,3,(n,id)=>{turn=n;thread=id},{tool})
    assert.deepEqual(results.map(r=>r.status),['completed','completed','completed'])
    assert.deepEqual(results.map(r=>r.usage.cachedInputTokens),[1024,2048,3072])
    // WS first requests an incremental continuation. Codex then supplies
    // the complete transcript including the prior tool result.
    assert.deepEqual(calls.map(c=>c.previous_response_id??null),webSocket?
      [null,'resp_1','resp_2',null,null,null,'resp_6']:[null,null,null,null,null,null])
    assert.equal(attempts,3,'Codex must own the retries')
    for(const data of calls) {
      assert.equal(data.model,'gpt-6.3-astra')
      assert.equal(data.type,webSocket?'response.create':undefined)
      assert.equal(data.store,false)
      assert.equal(data.prompt_cache_key,thread)
      assert.equal(data.client_metadata.thread_id,thread)
    }
    const [first,...retries]=calls.slice(-4,-1)
    assert.ok(fullTimes[2]-fullTimes[1]>=1800,'client waited for the second owner refusal')
    assert.ok(first.client_metadata.turn_id)
    for(const data of calls.slice(2,-1))assert.equal(data.client_metadata.turn_id,first.client_metadata.turn_id)
    for(const data of retries)for(const key of ['input','instructions','tools','reasoning','text','service_tier'])
      assert.deepEqual(data[key],first[key],key)
    assert.deepEqual(first.input.find(i=>i.type==='agent_message'),agent)
    assert.deepEqual(first.input.find(i=>i.type==='function_call'),call)
    assert.equal(first.input.find(i=>i.type==='function_call_output' && i.call_id===call.call_id)?.output,'tool-result')
    const prior=first.input.find(i=>i.type==='reasoning')
    assert.equal(prior.encrypted_content,reasoning.encrypted_content)
    assert.deepEqual(prior.summary,reasoning.summary)
    for(const text of ['user-test-1','answer-1','user-test-2'])assert.ok(first.input.some(i=>i.content?.some(c=>c.text===text)))
    const next=calls.at(-1)
    if(webSocket)assert.equal(next.input.length,1)
    else {
      assert.deepEqual(next.input.slice(0,first.input.length),first.input)
      assert.ok(next.input.some(i=>i.content?.some(c=>c.text==='answer-2')))
    }
    assert.ok(next.input.some(i=>i.content?.some(c=>c.text==='user-test-3')))
    console.log('Codex recovered in the original '+(webSocket?'WS':'HTTP')+' thread after repeated owner refusals')
  } finally {
    relay.closeTunnels()
    relay.close()
    relay.closeAllConnections()
    ws.close()
  }
}
await check(false)
await check(true)
