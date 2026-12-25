// Opt-in test for a local Codex installation signed into ChatGPT. The mock
// transport is in memory. No inference requests leave the test process.
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {Readable} from 'node:stream'
import {once} from 'node:events'
import {randomBytes} from 'node:crypto'
import {homedir,tmpdir} from 'node:os'
import {join} from 'node:path'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {createRelay} from '../src/relay.mjs'
import {decode} from '../src/protocol.mjs'
import {Quota} from '../src/quota.mjs'

const prefix='/'+randomBytes(16).toString('hex')+'/codex'
const cfg={mode:'auto',providers:[{id:'first',baseUrl:'https://first.test/v1',key:'first'},
                                {id:'other',baseUrl:'https://other.test/v1',key:'other'}]}
const models=JSON.parse(readFileSync(join(process.env.CODEX_HOME||join(homedir(),'.codex'),'models_cache.json'))).models
const mock=(status,payload,type='application/json')=>({status,headers:{'content-type':type},
  stream:Readable.from([Buffer.from(typeof payload==='string'?payload:JSON.stringify(payload))])})
const targets=[], seen=[], events=[]
let turn=1, account
const quota=new Quota()
async function send(req) {
  const {hostname,pathname}=new URL(req.url)
  if (pathname.endsWith('/models')) return mock(200,{models})
  if (!pathname.endsWith('/responses')) return mock(404,{})
  const body=JSON.parse(await decode(req.body,req.headers['content-encoding']))
  const text=JSON.stringify(body.input)
  targets.push(hostname)
  if (hostname==='chatgpt.com') {
    account=req.headers['chatgpt-account-id']
    if (turn===2) return mock(429,{error:{type:'usage_limit_reached',resets_in_seconds:3600}})
  }
  seen.push({number:turn,previous:Array.from({length:turn-1},(_,i)=>text.includes('reply-test-'+(i+1))),
    full:!body.previous_response_id && text.includes('user-test-1'),
    independent:hostname==='chatgpt.com' || !req.headers['chatgpt-account-id'] && !body.client_metadata})
  const item={type:'message',id:'msg_'+turn,role:'assistant',content:[{type:'output_text',text:'reply-test-'+turn}]}
  const response={id:'resp_'+turn}
  const frames=[{type:'response.created',response},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{...response,status:'completed',output:[item]}}]
  return mock(200,frames.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''),'text/event-stream')
}
const relay=createRelay({prefix,settings:()=>cfg,quota,send,report:(...e)=>events.push(e)})
relay.listen(0,'127.0.0.1')
await once(relay,'listening')
const endpoint='http://127.0.0.1:'+relay.address().port+prefix
const proc=spawn(process.env.CODEX_APP_RUNTIME_CLI_PATH||'codex',['app-server','--stdio',
  '-c','openai_base_url="'+endpoint+'"','-c','notify=[]'],{windowsHide:true,timeout:70000,stdio:['pipe','pipe','ignore'],
    env:{...process.env,CODEX_INTERNAL_ORIGINATOR_OVERRIDE:'Codex Desktop'}})
const rpc=(method,id,params)=>proc.stdin.write(JSON.stringify({method,id,params})+'\n')
let threadId
try {
  rpc('initialize',1,{clientInfo:{name:'codex_relay_test',title:'Codex Relay test',version:'1.0.0'}})
  for await (const line of createInterface({input:proc.stdout})) {
    const {id,method,params,result,error}=JSON.parse(line)
    if (error) throw new Error('RPC '+id+' failed: '+error.code)
    if (id===1) {
      rpc('initialized')
      rpc('thread/start',2,{model:'gpt-6.3-astra',modelProvider:'openai',cwd:tmpdir(),
        ephemeral:true,approvalPolicy:'never',sandbox:'read-only'})
    }
    if (id===2) {
      threadId=result.thread.id
      rpc('turn/start',10+turn,{threadId,input:[{type:'text',text:'user-test-'+turn}]})
    }
    if (method==='turn/completed' && params.threadId===threadId) {
      assert.equal(params.turn.status,'completed')
      if (++turn===5) break
      if (turn===3) cfg.mode='other'
      if (turn===4) {
        cfg.mode='auto'
        quota.update({accountId:account,ordinaryUsageAllowed:true,rateLimits:{limitId:'codex'}})
      }
      rpc('turn/start',10+turn,{threadId,input:[{type:'text',text:'user-test-'+turn}]})
    }
  }
  console.log('Routes:',targets,'\nTranscript checks:',seen)
  assert.deepEqual(targets,['chatgpt.com','chatgpt.com','first.test','other.test','chatgpt.com'])
  assert.equal(seen.length,4)
  assert.ok(seen.every(r=>r.full && r.independent && r.previous.every(Boolean)))
  console.log('Single Codex thread, four turns: OK')
} finally {
  proc.stdin.end()
  if (proc.exitCode===null) proc.kill()
  relay.close()
  relay.closeAllConnections()
}
