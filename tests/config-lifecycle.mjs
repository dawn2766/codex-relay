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
const httpd=http.createServer(async(req,res)=>{
  const raw=await readBody(req)
  if (req.url.includes('/models')) {
    res.setHeader('content-type','application/json')
    return res.end('{"models":[]}')
  }
  if (!req.url.endsWith('/responses')) {res.writeHead(404);res.end();return}
  const payload=JSON.parse(await decode(raw,req.headers['content-encoding']))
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
writeFileSync(config,'openai_base_url = "'+url+'/before"\nthread_unload_delay_secs = 1\ncli_auth_credentials_store = "file"\n'+
  '[model_providers.native]\nname = "Native"\nbase_url = "'+url+'/native"\nwire_api = "responses"\nenv_key = "RELAY_FIXTURE_API_KEY"\n')
writeFileSync(join(dir,'auth.json'),JSON.stringify({OPENAI_API_KEY:'local-dummy'}))
const env=fixtureEnv(dir)
const proc=spawn(process.env.CODEX_APP_RUNTIME_CLI_PATH||'codex',['app-server','--stdio'],
  {env,cwd:dir,windowsHide:true,timeout:50000,stdio:['pipe','pipe','ignore']})
const rpc=(method,id,params)=>proc.stdin.write(JSON.stringify({method,id,params})+'\n')
const start={model:'gpt-6.3-astra',cwd:dir,approvalPolicy:'never',sandbox:'read-only'}
const ask=id=>rpc('turn/start',20+calls.length,{threadId:id,input:[{type:'text',text:'test'}]})
let threadId,nativeId,providerChanged=false,resumeStatus
try {
  rpc('initialize',1,{clientInfo:{name:'codex_relay_test',title:'Relay check',version:'1.0.0'},capabilities:{experimentalApi:true}})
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
  assert.equal(calls[2]?.route,'/after/responses')
  assert.deepEqual(calls[3],{route:'/after/responses',previous:true})
  assert.deepEqual(calls[4],{route:'/native/responses',previous:false})
  assert.ok(['modelProviderMismatch','openai'].includes(resumeStatus))
  if(resumeStatus==='openai') {
    assert.deepEqual(calls[5],{route:'/after/responses',previous:true})
    assert.equal(calls[6].route,'/native/responses')
    assert.equal(calls[7].route,'/after/responses')
  }
} finally {
  proc.stdin.end()
  if(proc.exitCode===null && proc.signalCode===null) {
    const stopped=once(proc,'exit')
    proc.kill()
    await stopped
  }
  httpd.close()
  httpd.closeAllConnections()
  const target=realpathSync(dir)
  if(dirname(target)===realpathSync(tmpdir()) && /^codexrelay-check-[a-zA-Z0-9]{6}$/.test(basename(target)))
    rmSync(target,{recursive:true,maxRetries:4,retryDelay:200})
}
