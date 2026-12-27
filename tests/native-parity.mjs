// Compare the same app-server with a native custom provider and with the
// built-in provider through Relay. Both upstreams are synthetic, loopback only.
import http from 'node:http'
import {once} from 'node:events'
import {Readable} from 'node:stream'
import assert from 'node:assert/strict'
import {emulateDesktop,runClient} from './codex-client.mjs'
import {createRelay} from '../src/relay.mjs'
import {Quota} from '../src/quota.mjs'
import {decode,readBody} from '../src/protocol.mjs'

const prefix='/12345678123456781234567812345678/codex'
// Same ID as the desktop account header. The tool's text belongs to the conversation.
const usageTool={name:'fixture_usage',output:JSON.stringify({accountId:'fixture-account',usedPercent:95})}
const cases=['normal','503','429','model_not_found','context_length_exceeded','before-headers','after-created','after-output']
const frame=(type,fields)=>'event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n'
async function exercise(mode,scenario,websockets=false) {
  const native=mode==='native'
  const calls=[]
  const quota=new Quota()
  const config={mode,providers:['first','second'].map(id=>({id,baseUrl:'https://'+id+'.test',key:'fixture-'+id}))}
  let thread,upgrades=0
  const originals=[]
  async function reply(path,headers,bytes,site) {
    const json=(status,data)=>({status,headers:{'content-type':'application/json'},
      stream:Readable.from([Buffer.from(JSON.stringify(data))])})
    if(path.endsWith('/models'))return json(200,{models:[]})
    if(!path.endsWith('/responses'))return json(404,{})
    const body=JSON.parse(await decode(bytes,headers['content-encoding']))
    calls.push({site,headers,body})
    const first=calls.length===1
    if(first && scenario==='before-headers')
      throw Object.assign(new Error('fixture reset'),{code:'ECONNRESET',unsent:false})
    if(first && (scenario==='503'||scenario==='429')) {
      const r=json(Number(scenario),{error:{message:'transient',code:scenario==='503'?'server_error':'rate_limit_exceeded'}})
      r.headers['retry-after']='1'
      return r
    }
    if(scenario==='context_length_exceeded'||scenario==='model_not_found')
      return json(400,{error:{type:'invalid_request_error',code:scenario,message:'fixture error'}})
    // A tool result forces another HTTP request within the first turn.
    const item=first && scenario==='normal'
      ? {type:'function_call',id:'fc_fixture',call_id:'call_fixture',name:usageTool.name,arguments:'{}'}
      : {type:'message',id:'msg_'+scenario+calls.length,role:'assistant',content:[{type:'output_text',text:'fixture'}]}
    const response={id:'resp_'+scenario+calls.length}
    const usage=scenario==='normal'?{input_tokens:4096,output_tokens:8,total_tokens:4104,
      input_tokens_details:{cached_tokens:1024*(calls.length-1),cache_write_tokens:512}}:undefined
    const stream=Readable.from((async function*(){
      yield Buffer.from(frame('response.created',{response}))
      if(first && scenario.startsWith('after-')) {
        if(scenario==='after-output') {
          yield Buffer.from(frame('response.output_item.added',{output_index:0,item:{...item,content:[]}}))
          yield Buffer.from(frame('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta:'partial'}))
        }
        await new Promise(resolve=>setTimeout(resolve,60))
        throw Object.assign(new Error('fixture reset'),{code:'ECONNRESET'})
      }
      yield Buffer.from(frame('response.output_item.done',{output_index:0,item})+
        frame('response.completed',{response:{...response,status:'completed',output:[item],usage}}))
    })())
    return {status:200,headers:{'content-type':'text/event-stream','x-codex-turn-state':'state-'+calls.length},stream}
  }
  const server=native?http.createServer(async(req,res)=>{
    const r=await reply(req.url,req.headers,await readBody(req),'first').catch(err=>{
      if(err.code!=='ECONNRESET')throw err
      res.destroy()
    })
    if(!r)return
    res.writeHead(r.status,r.headers)
    r.stream.on('error',()=>res.destroy()).pipe(res)
  }):createRelay({prefix,quota,settings:()=>config,send:async req=>reply(req.url,req.headers,
    Buffer.isBuffer(req.body)?req.body:await readBody(req.body),new URL(req.url).hostname.split('.')[0])})
  if(!native)emulateDesktop(server)
  server.prependListener('upgrade',(req,socket)=>{
    assert.equal(req.headers.upgrade,'websocket')
    upgrades++
    if(native)socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
  })
  server.prependListener('request',req=>{
    if(!req.url.endsWith('/responses'))return
    assert.equal(req.method,'POST')
    assert.equal(req.httpVersion,'1.1')
    if(native)return
    const chunks=[]
    req.on('data',chunk=>chunks.push(chunk))
    originals.push({chunks,encoding:req.headers['content-encoding']})
  })
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const endpoint='http://127.0.0.1:'+server.address().port+prefix
    const results=await runClient(endpoint,scenario==='normal'?2:1,(_,id)=>{
      thread=id
      if(!native && (scenario==='before-headers'||scenario.startsWith('after-'))) {
        config.mode='auto'
        quota.denied('fixture-account',quota.now()+120,'gpt-6.3-astra')
      }
    },{native,priority:scenario==='normal',websockets,tool:scenario==='normal'?usageTool:undefined})
    const outcome={test:scenario,...results[0],sites:calls.map(c=>c.site).join(',')}
    const {body,headers}=calls[0]
    if(scenario==='normal') {
      assert.ok(results.every(r=>r.status==='completed'))
      assert.deepEqual(results.map(r=>r.usage?.cachedInputTokens),[1024,2048])
      assert.deepEqual(results.map(r=>r.usage?.cacheWriteInputTokens),[512,512])
      assert.equal(upgrades,native && !websockets?0:1)
      assert.deepEqual(calls.map(c=>c.headers['x-codex-turn-state']),[undefined,'state-1',undefined])
      for(const [i,{body,headers}] of calls.slice(1).entries()) {
        const previous=calls[i].body
        assert.deepEqual(body.input.slice(0,previous.input.length),previous.input)
        assert.deepEqual(body.tools,previous.tools)
        assert.equal(body.instructions,previous.instructions)
        const result=body.input.find(i=>i.type==='function_call_output' && i.call_id==='call_fixture')
        assert.equal(result.output,usageTool.output)
        assert.equal(headers['chatgpt-account-id'],undefined)
      }
      for(const call of calls) {
        assert.equal(call.body.prompt_cache_key,thread)
        assert.equal(call.headers['thread-id'],thread)
        assert.equal(call.headers['session-id'],thread)
        assert.equal(call.headers['x-client-request-id'],thread)
        assert.equal(call.headers['content-encoding'],undefined)
        assert.equal(call.body.previous_response_id,undefined)
        assert.ok(JSON.stringify(call.body.input).includes('user-test-1'))
        assert.equal(call.body.client_metadata.thread_id,thread)
        assert.equal(call.body.client_metadata['x-codex-window-id'],call.headers['x-codex-window-id'])
        assert.equal(JSON.parse(call.headers['x-codex-turn-metadata']).thread_id,thread)
      }
    }
    if(!native)for(const [i,{body,headers}] of calls.entries()) {
      assert.equal(headers.authorization,'Bearer fixture-first')
      assert.ok(!headers.cookie && !headers['chatgpt-account-id'])
      const original=originals[i]
      const submitted=JSON.parse(await decode(Buffer.concat(original.chunks),original.encoding))
      // The client can build different tool descriptions for built-in and
      // custom providers. Only private message metadata may be removed here.
      const input=submitted.input.map(({internal_chat_message_metadata_passthrough,...item})=>item)
      assert.deepEqual(body,{...submitted,input})
    }
    return {outcome,body,headers}
  }finally{server.close();server.closeAllConnections()}
}
const rows=[]
await exercise('native','normal',true)
console.log('OK  WebSocket opt-in falls back to complete HTTP requests after 426')
for(const name of cases)rows.push(await Promise.all([exercise('native',name),exercise('first',name)]))
const [direct,relay]=[0,1].map(i=>({...rows[0][i],outcomes:rows.map(row=>row[i].outcome)}))
console.table(direct.outcomes.map((d,i)=>({test:d.test,direct:d.kind??d.status,viaRelay:relay.outcomes[i].kind??relay.outcomes[i].status,
  directRoute:d.sites,relayRoute:relay.outcomes[i].sites})))
assert.deepEqual(direct.outcomes,relay.outcomes)
for(const {test,status} of direct.outcomes)if(!test.includes('_'))assert.equal(status,'completed')
assert.equal(direct.body.service_tier,'priority')
assert.deepEqual(Object.keys(relay.body).sort(),Object.keys(direct.body).sort())
assert.deepEqual(Object.keys(relay.body.client_metadata).sort(),Object.keys(direct.body.client_metadata).sort())
const applicationHeaders=h=>Object.keys(h).filter(k=>!['host','content-length','connection'].includes(k)).sort()
assert.deepEqual(applicationHeaders(relay.headers),applicationHeaders(direct.headers))
for(const field of ['model','service_tier','instructions','tools','parallel_tool_calls','tool_choice','text','include','reasoning','store','stream'])
  assert.deepEqual(relay.body[field],direct.body[field],field+' changed')
for(const name of ['user-agent','accept','accept-encoding','x-codex-exclude','x-codex-exclude-stream-fields',
  'x-codex-beta-features','x-openai-internal-codex-responses-lite'])
  assert.equal(relay.headers[name],direct.headers[name],name+' changed')
console.log('OK  native and Relay preserve cache prefixes, cache usage, tool output including accountId, headers, metadata and turn state')
