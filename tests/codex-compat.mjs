// A real Codex client, a temporary home, and two loopback-only providers.
import {once} from 'node:events'
import {Readable} from 'node:stream'
import assert from 'node:assert/strict'
import {emulateDesktop,runClient} from './codex-client.mjs'
import {createRelay} from '../src/relay.mjs'
import {Quota} from '../src/quota.mjs'

const prefix='/12345678123456781234567812345678/codex'
const cfg={mode:'first',providers:['first','second'].map(id=>({
  id,baseUrl:'https://'+id+'.test/v1',key:'fixture-'+id,compactEndpoint:id==='second'
}))}
const compact={type:'compaction',id:'cmp_fixture',encrypted_content:'opaque-fixture'}
const reasoning={type:'reasoning',id:'rs_fixture',encrypted_content:'source-only',
  summary:[{type:'summary_text',text:'short summary'}]}
const requests=[]
const mock=(status,data,type='application/json')=>({status,headers:{'content-type':type},
  stream:Readable.from([Buffer.from(typeof data==='string'?data:JSON.stringify(data))])})
async function send({url,body}) {
  if(url.endsWith('/models'))return mock(200,{models:[]})
  const data=JSON.parse(body)
  requests.push({url,data})
  if(url.endsWith('/compact')) {
    if(data.input.some(i=>i.type==='reasoning' && i.encrypted_content))
      return mock(400,{error:{type:'invalid_request_error',code:'invalid_encrypted_content'}})
    return mock(200,{object:'response.compaction',id:'resp_compact',output:[compact],
      usage:{input_tokens:100,output_tokens:10,total_tokens:110}})
  }
  const response={id:'resp_'+requests.length}
  const output=requests.length===1?[reasoning,{type:'custom_tool_call',id:'call_test',call_id:'call_test',
    name:'fixture_unknown',input:'test',status:'completed'}]:
    [{type:'message',id:'msg_'+requests.length,role:'assistant',content:[{type:'output_text',text:'done'}]}]
  const events=[{type:'response.created',response},
    ...output.map((item,output_index)=>({type:'response.output_item.done',output_index,item})),
    {type:'response.completed',response:{...response,status:'completed',output}}]
  return mock(200,events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''),'text/event-stream')
}
const server=createRelay({prefix,settings:()=>cfg,quota:new Quota(),send})
emulateDesktop(server)
server.listen(0,'127.0.0.1')
await once(server,'listening')
try {
  const turns=await runClient('http://127.0.0.1:'+server.address().port+prefix,3,
    turn=>{if(turn===2)cfg.mode='second'},{compactTurn:2})
  assert.deepEqual(turns.map(t=>t.status),['completed','completed','completed'])
  const [a,b]=cfg.providers.map(s=>s.baseUrl+'/responses')
  assert.deepEqual(requests.map(r=>r.url),[a,a,b+'/compact',b+'/compact',b])
  for(const {data} of requests.slice(1,4)) {
    const call=data.input.find(i=>i.type==='custom_tool_call')
    assert.equal(call.id,'ctc_test')
    assert.equal(call.call_id,'call_test')
    assert.equal(data.input.find(i=>i.type==='custom_tool_call_output').call_id,call.call_id)
    assert.ok(!data.input.some(i=>i.type==='compaction_trigger'))
  }
  const prior=requests[3].data.input.find(i=>i.type==='reasoning')
  assert.deepEqual(prior.summary,reasoning.summary)
  assert.equal(prior.encrypted_content,undefined)
  const last=requests.at(-1).data.input
  assert.ok(last.some(i=>i.type==='compaction' && i.encrypted_content===compact.encrypted_content))
  assert.ok(JSON.stringify(last).includes('user-test-1'))
  console.log('Codex retained the original user input and the standalone compaction across a provider switch')
} finally {server.close();server.closeAllConnections()}
