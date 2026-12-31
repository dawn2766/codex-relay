// Force two mid-turn compactions with synthetic token counts. The client
// decides when to compact and how to rebuild history. Never switch modes.
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {Readable} from 'node:stream'
import {emulateDesktop,runClient} from './codex-client.mjs'
import {createRelay} from '../src/relay.mjs'
import {Quota} from '../src/quota.mjs'

const prefix='/12345678123456781234567812345678/codex',model='gpt-6.3-astra'
const first={id:'first',baseUrl:'https://first.test/v1',key:'fixture-first',models:[model],
  excludeFromAuto:true}
const second={id:'second',baseUrl:'https://second.test/v1',key:'fixture-second',models:[model]}
const tool={name:'fixture_progress',contentItems:[{type:'inputText',text:'progress-C91'}]}
const state='x-codex-turn-state'
const reply=(type,text,headers={})=>({status:200,headers:{'content-type':type,...headers},
  stream:Readable.from([Buffer.from(text)])})

async function send(calls,{url,headers,body}) {
  if(url.endsWith('/models'))return reply('application/json','{"models":[]}')
  const meta=JSON.parse(headers['x-codex-turn-metadata']??'{}')
  const main=meta.request_kind==='turn' || meta.request_kind==='compaction'
  const data=main?JSON.parse(body):null
  if(main)calls.push({url,headers,meta,data})
  const n=calls.length
  const compact=data?.input.at(-1)?.type==='compaction_trigger'
  const call=main && !compact && (n===1 || n===3)
  const item=call?{type:'function_call',name:tool.name,id:'fc_'+n,call_id:'call_'+n,arguments:'{}'}:
    compact?{type:'compaction',id:'cmp_'+n,encrypted_content:'opaque-'+n}:
    {type:'message',id:'msg_'+n,role:'assistant',content:[{type:'output_text',text:'answer-'+n}]}
  const input_tokens=call?156000:300
  const usage={input_tokens,output_tokens:50,total_tokens:input_tokens+50}
  const response={id:'resp_'+n}
  const events=[{type:'response.created',response},{type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{...response,status:'completed',output:[item],usage}}]
  return reply('text/event-stream',events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''),
    {[state]:url.startsWith(first.baseUrl)?'first-state':'second-state'})
}

async function check(compactTarget,expected) {
  const cfg={mode:'first',login:'chatgpt',providers:[{...first,compactTarget},second]}
  const calls=[]
  const quota=new Quota()
  quota.configure({fiveHour:5,week:2})
  quota.update({accountId:'fixture-account',ordinaryUsageAllowed:true,rateLimits:{limitId:'codex',
    primary:{usedPercent:96,windowDurationMins:300,resetsAt:quota.now()+600},
    secondary:{usedPercent:15,windowDurationMins:10080,resetsAt:quota.now()+7200}}})
  const server=createRelay({prefix,settings:()=>cfg,quota,send:req=>send(calls,req)})
  emulateDesktop(server)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  try {
    let thread
    const turns=await runClient('http://127.0.0.1:'+server.address().port+prefix,2,(_,id)=>{thread=id},
      {tool,autoCompactLimit:50000})
    assert.deepEqual(turns.map(t=>t.status),['completed','completed'])
    assert.deepEqual(calls.map(c=>c.url),expected.map(site=>site.baseUrl+'/responses'))
    for(const [index,{data,meta,headers}] of calls.entries()) {
      assert.equal(data.model,model)
      assert.equal(data.prompt_cache_key,thread)
      const site=expected[index]
      assert.equal(headers.authorization,'Bearer '+site.key)
      assert.equal(headers[state],index>=2 && index<5?site.id+'-state':undefined)
      assert.ok(JSON.stringify(data.input).includes('user-test-1'))
      if(index===1 || index===3) {
        assert.equal(meta.compaction.phase,'mid_turn')
        assert.equal(data.input.at(-1).type,'compaction_trigger')
        const result=data.input.find(i=>i.type==='function_call_output' && i.call_id==='call_'+index)
        assert.equal(result?.output,'progress-C91')
        assert.ok(data.input.some(i=>i.type==='function_call' && i.call_id===result.call_id && i.name===tool.name))
      }
      const history=data.input.filter(i=>i.type==='compaction').map(i=>i.encrypted_content)
      assert.deepEqual(history,index<2?[]:[index<4?'opaque-2':'opaque-4'])
    }
    assert.ok(JSON.stringify(calls.at(-1).data.input).includes('user-test-2'))
    assert.equal(cfg.mode,'first')
    console.log('Codex kept the model, tool results and cache key across two mid-turn compactions and the next turn ('+compactTarget+')')
  } finally {server.close();server.closeAllConnections()}
}

await check('auto',[first,second,second,second,second,second])
await check('compact',[first,second,first,second,first,first])
