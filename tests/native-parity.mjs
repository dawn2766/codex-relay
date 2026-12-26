// Compare the same app-server with a native custom provider and with the
// built-in provider through Relay. Both upstreams are synthetic, loopback only.
import http from 'node:http'
import {once} from 'node:events'
import {Readable} from 'node:stream'
import assert from 'node:assert/strict'
import {runClient} from './codex-client.mjs'
import {createRelay} from '../src/relay.mjs'
import {Quota} from '../src/quota.mjs'
import {decode,readBody} from '../src/protocol.mjs'

const prefix='/12345678123456781234567812345678/codex'
const cases=['normal','503','429','model_not_found','context_length_exceeded','before-headers','after-created','after-output']
const frame=(type,fields)=>'event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n'
async function exercise(mode,scenario) {
  const native=mode==='native'
  const calls=[]
  const quota=new Quota()
  const config={mode,providers:['first','second'].map(id=>({id,baseUrl:'https://'+id+'.test',key:'fixture-'+id}))}
  let thread,original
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
    const item={type:'message',id:'msg_'+scenario,role:'assistant',content:[{type:'output_text',text:'fixture'}]}
    const response={id:'resp_'+scenario}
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
        frame('response.completed',{response:{...response,status:'completed',output:[item]}}))
    })())
    return {status:200,headers:{'content-type':'text/event-stream'},stream}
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
  if(!native)server.prependListener('request',req=>{
    if(req.url.endsWith('/responses') && req.method==='POST' && !original) {
      const chunks=[]
      req.on('data',chunk=>chunks.push(chunk))
      original={chunks,encoding:req.headers['content-encoding']}
    }
    req.headers['chatgpt-account-id']='fixture-account'
    req.headers.originator='Codex Desktop'
  })
  try {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const endpoint='http://127.0.0.1:'+server.address().port+prefix
    const [result]=await runClient(endpoint,1,(_,id)=>{
      thread=id
      if(!native && (scenario==='before-headers'||scenario.startsWith('after-'))) {
        config.mode='auto'
        quota.denied('fixture-account',quota.now()+120,'gpt-6.3-astra')
      }
    },{native,priority:scenario==='normal'})
    const outcome={test:scenario,...result,sites:calls.map(c=>c.site).join(',')}
    const {body,headers}=calls[0]
    if(!native){
      assert.equal(headers.authorization,'Bearer fixture-first')
      assert.ok(!headers.cookie && !headers['chatgpt-account-id'] && !body.client_metadata)
      assert.notEqual(body.prompt_cache_key,thread)
      const submitted=JSON.parse(await decode(Buffer.concat(original.chunks),original.encoding))
      // The client can build different tool descriptions for built-in and
      // custom providers. Only private message metadata may be removed here.
      const input=submitted.input.map(({internal_chat_message_metadata_passthrough,...item})=>item)
      assert.ok(JSON.stringify(body.input)===JSON.stringify(input),'gateway changed the transcript or tools')
      for(const name of ['session-id','thread-id'])if(headers[name])assert.equal(headers[name],body.prompt_cache_key)
    }
    return {outcome,body,headers}
  }finally{server.close();server.closeAllConnections()}
}
const rows=[]
for(const name of cases)rows.push(await Promise.all([exercise('native',name),exercise('first',name)]))
const [direct,relay]=[0,1].map(i=>({...rows[0][i],outcomes:rows.map(row=>row[i].outcome)}))
console.table(direct.outcomes.map((d,i)=>({test:d.test,direct:d.kind??d.status,viaRelay:relay.outcomes[i].kind??relay.outcomes[i].status,
  directRoute:d.sites,relayRoute:relay.outcomes[i].sites})))
assert.deepEqual(direct.outcomes,relay.outcomes)
for(const {test,status} of direct.outcomes)if(!test.includes('_'))assert.equal(status,'completed')
assert.equal(direct.body.service_tier,'priority')
for(const field of ['model','service_tier','instructions','tools','parallel_tool_calls','tool_choice','text','include','reasoning','store','stream'])
  assert.deepEqual(relay.body[field],direct.body[field],field+' changed')
for(const name of ['user-agent','accept','accept-encoding','x-codex-exclude','x-codex-exclude-stream-fields',
  'x-codex-beta-features','x-openai-internal-codex-responses-lite'])
  assert.equal(relay.headers[name],direct.headers[name],name+' changed')
console.log('OK  native and Relay match on retries, error categories, selected inference options and client identity')
