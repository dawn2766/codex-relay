// Use a fresh local app-server, isolated home and synthetic API identity.
// Neither a working login nor an external service is needed for this test.
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {tmpdir} from 'node:os'
import {mkdtempSync,writeFileSync,realpathSync,rmSync} from 'node:fs'
import {basename,dirname,join} from 'node:path'
import {once} from 'node:events'
import assert from 'node:assert/strict'

export function fixtureEnv(dir) {
  const env={CODEX_HOME:dir,RELAY_FIXTURE_API_KEY:'fixture-native',NO_PROXY:'127.0.0.1,localhost'}
  for(const k of ['PATH','PATHEXT','WINDIR','SYSTEMROOT','ComSpec','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA','HOME'])
    if(process.env[k])env[k]=process.env[k]
  return env
}

// A fast handshake lets Codex prewarm the socket before the first turn.
// Complete that request without consuming a scripted answer or tool call.
export function prewarm(peer,body) {
  if(body.generate!==false)return false
  // Some models include their base instructions during warmup.
  assert.ok(body.input.every(item=>item.role==='developer' || item.role==='system'))
  peer.send(JSON.stringify({type:'response.completed',response:{id:'resp_warm',status:'completed',output:[]}}))
  return true
}

// The fixture has no ChatGPT login. Emulate only the desktop envelope on
// both the WebSocket handshake and the HTTP requests that follow it.
export function emulateDesktop(server) {
  for(const event of ['upgrade','request'])server.prependListener(event,req=>{
    req.headers['chatgpt-account-id']='fixture-account'
    req.headers.originator='Codex Desktop'
  })
}

export async function runClient(url, turns, before, {native=false,priority=false,threadSource,websockets=false,tool,attachments,im=false,compactTurn,autoCompactLimit}={}) {
  assert.equal(new URL(url).hostname,'127.0.0.1')
  const parent=realpathSync(tmpdir())
  const dir=mkdtempSync(join(parent,'codexrelay-session-'))
  const modelProvider=native?'native':'openai'
  const config=native?'model_provider="native"\n[model_providers.native]\nname="Native"\nbase_url="'+url+
    '"\nwire_api="responses"\nenv_key="RELAY_FIXTURE_API_KEY"'+(websockets?'\nsupports_websockets=true':'')
    :'openai_base_url="'+url+'"'
  const env=fixtureEnv(dir)
  const results=[]
  let proc,threadId,usage
  try {
    const limit=autoCompactLimit?'model_auto_compact_token_limit='+autoCompactLimit+'\n':''
    writeFileSync(join(dir,'config.toml'),'cli_auth_credentials_store="file"\nanalytics.enabled=false\n'+limit+config+'\n')
    writeFileSync(join(dir,'auth.json'),JSON.stringify({OPENAI_API_KEY:'local-dummy'}))
    const args=im?['app-server','-c','plugins.codex-im@codex-im-labs.enabled=false']:['app-server','--stdio']
    proc=spawn(process.env.CODEX_APP_RUNTIME_CLI_PATH||'codex',args,
      {cwd:dir,windowsHide:true,timeout:60000,stdio:['pipe','pipe','ignore'],env})
    await once(proc,'spawn')
    const rpc=(method,id,params)=>proc.stdin.write(JSON.stringify({method,id,params})+'\n')
    const next=()=>{
      const turn=results.length+1
      usage=undefined
      before(turn,threadId)
      if(turn===compactTurn)return rpc('thread/compact/start',10+turn,{threadId})
      const input=[{type:'text',text:'user-test-'+turn},...(attachments?.(dir,turn)??[])]
      rpc('turn/start',10+turn,{threadId,input,
        ...(priority?{serviceTier:'priority'}:{})})
    }
    const clientInfo=im?{name:'codex-im',title:'Codex IM'}:{name:'codex_relay_test',title:'Codex Relay test'}
    rpc('initialize',1,{clientInfo:{...clientInfo,version:'1.0.0'},
      capabilities:{experimentalApi:!!tool}})
    for await(const line of createInterface({input:proc.stdout})) {
      const {id,method,params,result,error}=JSON.parse(line)
      if(error)throw new Error('RPC '+id+' failed: '+error.code)
      // App-server tool requests use their own sequence, which can reuse
      // the numeric IDs of initialize and thread/start responses.
      if(!method && id===1) {
        rpc('initialized')
        rpc('thread/start',2,{model:'gpt-6.3-astra',modelProvider,cwd:dir,threadSource,
          dynamicTools:tool && [{type:'function',name:tool.name,description:'Fixture',inputSchema:{type:'object',properties:{}}}],
          ephemeral:true,approvalPolicy:'never',sandbox:'read-only'})
      }
      if(!method && id===2){threadId=result.thread.id;next()}
      if(method==='item/tool/call') {
        assert.equal(params.tool,tool.name)
        proc.stdin.write(JSON.stringify({id,result:{success:true,contentItems:tool.contentItems}})+'\n')
      }
      if(method==='thread/tokenUsage/updated' && params.threadId===threadId)usage=params.tokenUsage.last
      if(method==='turn/completed' && params.threadId===threadId) {
        results.push({status:params.turn.status,kind:params.turn.error?.codexErrorInfo,usage})
        if(results.length===turns)break
        next()
      }
    }
    assert.equal(results.length,turns,'app-server did not complete the scheduled turns')
    return results
  } finally {
    if(proc?.pid && proc.exitCode===null && proc.signalCode===null) {
      const stopped=once(proc,'exit')
      proc.stdin.end()
      proc.kill()
      await stopped
    }
    const target=realpathSync(dir)
    if(dirname(target)===parent && /^codexrelay-session-[a-zA-Z0-9]{6}$/.test(basename(target)))
      rmSync(target,{recursive:true,maxRetries:4,retryDelay:250})
  }
}
