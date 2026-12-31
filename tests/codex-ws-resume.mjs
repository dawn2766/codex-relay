// One real Codex thread, synthetic providers and loopback-only traffic.
// A 426 at any intermediate step would leave every later turn on HTTP.
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {Readable} from 'node:stream'
import {WebSocket,WebSocketServer} from 'ws'
import {emulateDesktop,runClient} from './codex-client.mjs'
import {createRelay} from '../src/relay.mjs'
import {Quota} from '../src/quota.mjs'

const prefix='/12345678123456781234567812345678/codex'
const tool={name:'fixture_resume',contentItems:[{type:'inputText',text:'result-C19'}]}
const compact={type:'compaction',id:'cmp_resume',encrypted_content:'window-C19'}
const reply=(type,text)=>({status:200,headers:{'content-type':type},stream:Readable.from([Buffer.from(text)])})

async function check(standalone) {
  const [plain,live,retry]=['plain','live','retry'].map(id=>({id,baseUrl:'https://'+id+'.test/v1',
    key:'fixture-'+id,webSocket:id!=='plain'}))
  if(standalone)live.compactEndpoint=true
  else live.compactTarget='compact'
  const cfg={mode:'plain',login:'chatgpt',providers:[plain,live,retry]}
  const provider=url=>cfg.providers.find(p=>p.baseUrl+'/responses'===url).id
  let now=1000,thread
  const quota=new Quota(()=>now)
  quota.configure({fiveHour:5,week:2})
  quota.update({login:'chatgpt',accountId:'fixture-account',ordinaryUsageAllowed:true,rateLimits:{limitId:'codex',
    primary:{windowDurationMins:300,usedPercent:96,resetsAt:now+1800}}})
  const calls=[],attempts=[]
  function answer(route,data) {
    calls.push({route,data})
    const n=calls.length
    const call=n===2 || (!standalone && n===3)
    const item=call?{type:'function_call',name:tool.name,id:'fc_'+n,call_id:'call_'+n,arguments:'{}'}:
      data.input.at(-1)?.type==='compaction_trigger'?compact:
      {type:'message',id:'msg_'+n,role:'assistant',content:[{type:'output_text',text:'answer-'+n}]}
    const input_tokens=call && n===3?156000:300
    const usage={input_tokens,output_tokens:10,total_tokens:input_tokens+10}
    const response={id:'resp_'+n}
    return [{type:'response.created',response},{type:'response.output_item.done',output_index:0,item},
      {type:'response.completed',response:{...response,status:'completed',output:[item],usage}}]
  }
  const ws=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(ws,'listening')
  ws.on('connection',(peer,req)=>{
    peer.on('error',()=>{})
    peer.on('message',bytes=>{
      for(const event of answer('ws'+req.url,JSON.parse(bytes)))peer.send(JSON.stringify(event))
    })
  })
  async function connect({url}) {
    const id=provider(url)
    attempts.push(id)
    if(id==='retry' && now<1060)throw new Error('fixture handshake failure')
    const peer=new WebSocket('ws://127.0.0.1:'+ws.address().port+'/'+id)
    await once(peer,'open')
    return {peer,headers:{}}
  }
  async function send({url,body}) {
    if(url.endsWith('/models'))return reply('application/json','{"models":[]}')
    const data=JSON.parse(body)
    if(url===live.baseUrl+'/responses/compact') {
      calls.push({route:'http/live/compact',data})
      return reply('application/json',JSON.stringify({object:'response.compaction',id:'resp_compact',output:[compact]}))
    }
    const events=answer('http/'+provider(url),data)
    return reply('text/event-stream',events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''))
  }
  const relay=createRelay({prefix,settings:()=>cfg,quota,connect,send})
  emulateDesktop(relay)
  relay.listen(0,'127.0.0.1')
  await once(relay,'listening')
  try {
    // The delegated case compacts and resumes during the second turn.
    const switchAt=standalone?5:3
    const turns=await runClient('http://127.0.0.1:'+relay.address().port+prefix,switchAt+2,(turn,id)=>{
      thread=id
      if(turn===2)cfg.mode='live'
      if(turn===switchAt){cfg.mode='retry';relay.closeIdleModels()}
      if(turn===switchAt+1)now+=59
      if(turn===switchAt+2)now+=2
    },{tool,...(standalone?{compactTurn:3}:{autoCompactLimit:50000})})
    assert.ok(turns.every(t=>t.status==='completed'))
    assert.deepEqual(calls.map(c=>c.route),['http/plain','ws/live','ws/live',
      standalone?'http/live/compact':'http/plain','ws/live','http/retry','http/retry','ws/retry'])
    assert.deepEqual(attempts.filter(id=>id==='retry'),['retry','retry'])
    for(const [index,{route,data}] of calls.entries()) {
      assert.equal(data.type,route.startsWith('ws/')?'response.create':undefined)
      assert.notEqual(data.generate,false)
      assert.equal(data.prompt_cache_key,thread)
      assert.equal(data.previous_response_id,index===2?'resp_2':undefined)
      if(index!==2)assert.ok(JSON.stringify(data.input).includes('user-test-1'))
      if(index>=4)assert.deepEqual(data.input.filter(i=>i.type==='compaction').map(i=>i.encrypted_content),['window-C19'])
    }
    const results=data=>data.input.filter(i=>i.type==='function_call_output').map(i=>[i.call_id,i.output])
    const result=['call_2','result-C19']
    assert.deepEqual(results(calls[2].data),[result])
    assert.deepEqual(results(calls[3].data),standalone?[result]:[result,['call_3','result-C19']])
    assert.deepEqual(calls[3].data.input.filter(i=>i.type==='function_call').map(i=>i.call_id),
      standalone?['call_2']:['call_2','call_3'])
    assert.equal(calls[3].data.input.at(-1)?.type==='compaction_trigger',!standalone)
    console.log('Codex resumed WS after HTTP, '+(standalone?'standalone':'delegated mid-turn')+' compaction and a handshake cooldown')
  } finally {
    relay.closeTunnels()
    relay.close()
    relay.closeAllConnections()
    ws.close()
  }
}

await check(true)
await check(false)
