// Real local Codex, temporary home and synthetic identity. No production
// routes, conversations, provider credentials or billable inference.
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {Readable} from 'node:stream'
import {once} from 'node:events'
import {randomBytes} from 'node:crypto'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {createRelay} from '../src/relay.mjs'
import {decode,readBody} from '../src/protocol.mjs'
import {Quota} from '../src/quota.mjs'

const prefix='/'+randomBytes(16).toString('hex')+'/codex'
const cfg={mode:'official',providers:[{id:'first',baseUrl:'https://first.test/v1',key:'first'},
                                {id:'other',baseUrl:'https://other.test/v1',key:'other'}]}
const mock=(status,payload,type='application/json')=>({status,headers:{'content-type':type},
  stream:Readable.from([Buffer.from(typeof payload==='string'?payload:JSON.stringify(payload))])})
const targets=[], seen=[], paid=[]
const recovery=[]
let turn=1, account, originalAgent, groupingHeaders
const quota=new Quota()
async function send(req) {
  const {hostname,pathname}=new URL(req.url)
  if (pathname.endsWith('/models')) return mock(200,{models:[]})
  if (!pathname.endsWith('/responses')) return mock(404,{})
  const bytes=Buffer.isBuffer(req.body)?req.body:await readBody(req.body)
  const body=JSON.parse(await decode(bytes,req.headers['content-encoding']))
  const text=JSON.stringify(body.input)
  targets.push(hostname)
  if (hostname==='chatgpt.com') {
    account=req.headers['chatgpt-account-id']
    if (turn===2) return mock(429,{error:{type:'usage_limit_reached',resets_in_seconds:3600}})
  } else {
    assert.match(originalAgent,/^Codex/i)
    assert.equal(req.headers['user-agent'],originalAgent)
    for(const name of groupingHeaders) {
      assert.equal(req.headers[name],body.prompt_cache_key)
      assert.notEqual(req.headers[name],threadId)
    }
    if(turn===4 || turn===5 || turn===7) {
      const first=!recovery.some(r=>r.turn===turn)
      recovery.push({turn,hostname,body})
      if(turn===5 && first) {
        const stream=Readable.from((async function*(){
          yield Buffer.from('data: {"type":"response.created","response":{"output":[]}}\n\n')
          throw Object.assign(new Error('stream reset'),{code:'ECONNRESET'})
        })())
        return {status:200,headers:{'content-type':'text/event-stream'},stream}
      }
      if(first || turn===7)
        throw Object.assign(new Error('fixture reset'),{code:'ECONNRESET',unsent:false,resetBeforeReply:true})
    }
    paid.push(body)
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
const relay=createRelay({prefix,settings:()=>cfg,quota,send})
// The fixture CLI signs in with a dummy key, so emulate only the two desktop
// envelope fields. Cache hints, tools and history come from the real client.
relay.prependListener('request',req=>{
  originalAgent=req.headers['user-agent']
  groupingHeaders=['thread-id','session-id','thread_id','session_id'].filter(name=>threadId && req.headers[name]===threadId)
  req.headers['chatgpt-account-id']='test-account'
  req.headers.originator='Codex Desktop'
})
relay.listen(0,'127.0.0.1')
await once(relay,'listening')
const endpoint='http://127.0.0.1:'+relay.address().port+prefix
const parent=realpathSync(tmpdir())
const dir=mkdtempSync(join(parent,'codexrelay-session-'))
writeFileSync(join(dir,'config.toml'),'openai_base_url = "'+endpoint+'"\ncli_auth_credentials_store = "file"\n')
writeFileSync(join(dir,'auth.json'),JSON.stringify({OPENAI_API_KEY:'local-dummy'}))
const env={...process.env,CODEX_HOME:dir}
for(const key of ['OPENAI_API_KEY','CODEX_API_KEY','OPENAI_BASE_URL'])delete env[key]
const proc=spawn(process.env.CODEX_APP_RUNTIME_CLI_PATH||'codex',['app-server','--stdio'],
  {cwd:dir,windowsHide:true,timeout:70000,stdio:['pipe','pipe','ignore'],env})
const rpc=(method,id,params)=>proc.stdin.write(JSON.stringify({method,id,params})+'\n')
let threadId
try {
  rpc('initialize',1,{clientInfo:{name:'codex_relay_test',title:'Codex Relay test',version:'1.0.0'}})
  for await (const line of createInterface({input:proc.stdout})) {
    const {id,method,params,result,error}=JSON.parse(line)
    if (error) throw new Error('RPC '+id+' failed: '+error.code)
    if (id===1) {
      rpc('initialized')
      rpc('thread/start',2,{model:'gpt-6.3-astra',modelProvider:'openai',cwd:dir,
        ephemeral:true,approvalPolicy:'never',sandbox:'read-only'})
    }
    if (id===2) {
      threadId=result.thread.id
      rpc('turn/start',10+turn,{threadId,input:[{type:'text',text:'user-test-'+turn}]})
    }
    if (method==='turn/completed' && params.threadId===threadId) {
      if(turn===7) {
        assert.equal(params.turn.status,'failed')
        break
      }
      assert.equal(params.turn.status,'completed')
      turn++
      if(turn===7)cfg.mode='first'
      if (turn===2) cfg.mode='auto'
      if (turn===4) cfg.mode='other'
      if (turn===5) cfg.mode='first'
      if (turn===6) {
        cfg.mode='auto'
        quota.update({accountId:account,ordinaryUsageAllowed:true,rateLimits:{limitId:'codex'}})
      }
      rpc('turn/start',10+turn,{threadId,input:[{type:'text',text:'user-test-'+turn}]})
    }
  }
  console.log('Routes:',targets,'\nTranscript checks:',seen)
  assert.deepEqual(targets,['chatgpt.com','chatgpt.com','first.test','first.test','other.test','other.test','first.test','first.test','chatgpt.com',
    'first.test','first.test'])
  assert.deepEqual(recovery.map(r=>r.turn),[4,4,5,5,7,7])
  for(let i=0;i<recovery.length;i+=2)
    assert.ok(JSON.stringify(recovery[i])===JSON.stringify(recovery[i+1]),'retry changed the billed request')
  assert.equal(seen.length,6)
  assert.ok(seen.every(r=>r.full && r.independent && r.previous.every(Boolean)))
  const [a,b,c,d]=paid.map(p=>p.prompt_cache_key)
  assert.match(a,/^[a-f0-9]{64}$/)
  assert.ok(a===b && a!==c && a===d && a!==threadId)
  for(let i=1;i<paid.length;i++) {
    const previous=paid[i-1]
    assert.ok(JSON.stringify(paid[i].input.slice(0,previous.input.length))===JSON.stringify(previous.input),'history prefix changed')
    for(const field of ['model','instructions','tools','tool_choice','parallel_tool_calls','text','reasoning','image'])
      assert.ok(JSON.stringify(paid[i][field])===JSON.stringify(previous[field]),field+' changed')
  }
  console.log('Single thread: six turns, native recovery before headers and after response.created, persistent reset stopped after two attempts')
} finally {
  proc.stdin.end()
  if (proc.exitCode===null && proc.signalCode===null) {
    const stopped=once(proc,'exit')
    proc.kill()
    await stopped
  }
  relay.close()
  relay.closeAllConnections()
  const target=realpathSync(dir)
  if(dirname(target)===parent && /^codexrelay-session-[a-zA-Z0-9]{6}$/.test(basename(target)))
    rmSync(target,{recursive:true,maxRetries:4,retryDelay:250})
}
