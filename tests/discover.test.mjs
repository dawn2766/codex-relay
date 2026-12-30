import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {Readable} from 'node:stream'
import {gzipSync} from 'node:zlib'
import {bind,discover,listModels} from '../src/discover.mjs'

const entry={base_url:'https://example.org/v1/',wire_api:'responses',env_key:'TEST_API_KEY'}
const doc=s=>({model_providers:{demo:s}})
const raw=doc(entry)

test('manual and imported sites preserve exact model IDs, and old settings opt into none',()=>{
  const [site]=discover(raw).sites
  assert.deepEqual(bind([site],raw)[0].models,[])
  const models=['Org/code-latest:free','gpt-6.3-astra','family@2026.12+v2']
  assert.deepEqual(bind([{...site,models:[...models,models[0]]}],raw)[0].models,models)
  for(const value of [null,{},'gpt-6',[null],[''],[' '],['line\nbreak'],['a'.repeat(161)]])
    assert.throws(()=>bind([{...site,models:value}],raw),/invalid_models/)
})

test('picker authenticates only to the approved site, deduplicates IDs and never prints provider content',async()=>{
  const token='inline-test-credential'
  const user=doc({base_url:entry.base_url,experimental_bearer_token:token})
  const [site]=discover(user).sites
  let calls=0
  const send=async req=>{
    calls++
    assert.equal(req.url,'https://example.org/v1/models')
    assert.equal(req.method,'GET')
    assert.deepEqual(req.headers,{authorization:'Bearer '+token,accept:'application/json'})
    const data=[{id:'z-v1'},{id:'Org/code:free'},{id:'z-v1'},{id:token},{id:'x\nbad'},{id:42},{other:'value'}]
    return {status:200,headers:{'content-encoding':'gzip'},stream:Readable.from([gzipSync(JSON.stringify({data}))])}
  }
  assert.deepEqual(await listModels(site,user,send),{models:['Org/code:free','z-v1']})
  for(const invalid of [{...site,disabled:true},{...site,baseUrl:'https://other.test'}, {...site,envKey:'OTHER_KEY'}])
    assert.deepEqual(await listModels(invalid,user,send),{error:'key'})
  assert.equal(calls,1)
  for(const status of [302,401,403,404,500]) {
    const stream=Readable.from([Buffer.from(token)])
    const result=await listModels(site,user,async()=>({status,stream}))
    assert.deepEqual(result,{error:status===401||status===403?'auth':'unsupported'})
    assert.ok(stream.destroyed)
  }
})

test('the desktop default and an active custom profile both disable subscription routing',()=>{
  assert.equal(discover(raw).official,true)
  assert.equal(discover({...raw,model_provider:'demo'}).provider,'demo')
  assert.equal(discover({...raw,model_provider:'demo'}).official,false)
  const profiled=discover({...raw,profile:'work',profiles:{work:{model_provider:'demo'}}})
  assert.equal(profiled.official,false)
  assert.equal(profiled.provider,'demo')
  assert.equal(profiled.sites[0].envKey,'TEST_API_KEY')
})

test('detects only independent credentials at approved HTTPS endpoints',()=>{
  const all=discover(raw)
  assert.deepEqual(all.sites,[{id:'demo',baseUrl:'https://example.org/v1',inline:false,envKey:'TEST_API_KEY',imported:true}])
  for(const override of [
    {wire_api:'chat'},{env_key:'OPENAI_API_KEY'},{env_key:'GITHUB_TOKEN'},{env_key:'PATH'},
    {requires_openai_auth:true},{auth:{command:'do-not-run'}},{http_headers:{Authorization:'never'}},
    {base_url:'http://public.example'},{base_url:'https://private@example.org/v1'},
    {base_url:'https://example.org/v1?token=test'},{base_url:'https://example.org/v1/responses'}
  ]) assert.equal(discover(doc({...entry,...override})).sites.length,0)
})

test('a removed, redirected or re-keyed site is suspended without transferring its old key',()=>{
  const s={...discover(raw).sites[0],key:'first-key'}
  assert.equal(bind([s],raw)[0].key,'first-key')
  for(const edited of [{},{model_providers:{}},doc({...entry,base_url:'https://other.example/v1'}),
    doc({...entry,env_key:'OTHER_API_KEY'}),doc({...entry,requires_openai_auth:true})])
    assert.equal(bind([s],edited)[0].key,'')
  assert.equal(bind([s],undefined)[0].key,'')
  assert.equal(bind([{...s,disabled:true}],raw)[0].key,'')
})

test('manual-only applies to imported and local sites without losing keys, models or transport',()=>{
  const site={...discover(raw).sites[0],key:'first-key',models:['gpt-6'],webSocket:true}
  for(const imported of [true,false]) {
    const [legacy]=bind([{...site,imported}],raw)
    assert.equal(legacy.excludeFromAuto,false)
    assert.deepEqual(bind([{...site,imported,excludeFromAuto:true}],raw),[{...legacy,excludeFromAuto:true}])
  }
})

test('WebSockets require explicit Relay opt-in even for old sites and enabled Codex providers',()=>{
  const site={...discover(raw).sites[0],key:'first-key'}
  const linked=supports_websockets=>doc({...entry,supports_websockets})
  for(const old of [{},{httpOnly:false},{httpOnly:true},{webSocket:'true'}])
    assert.equal(bind([{...site,...old}],linked(true))[0].webSocket,false)
  site.webSocket=true
  assert.equal(bind([site],raw)[0].webSocket,true)
  assert.equal(bind([site],linked(false))[0].webSocket,false)
  assert.equal(bind([site],linked(true))[0].webSocket,true)
})

test('inline keys are resolved by the worker, never printed in discovery or parser errors',t=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-fixture-'))
  const file=join(dir,'config.toml')
  t.after(()=>{unlinkSync(file);rmdirSync(dir)})
  const run=()=>spawnSync(process.execPath,['src/discover.mjs'],{env:{...process.env,CODEX_HOME:dir},encoding:'utf8',windowsHide:true})
  const token='fake-inline-secret'
  writeFileSync(file,'[model_providers."demo"]\nbase_url="https://example.org/v1"\nexperimental_bearer_token="'+token+'"\n')
  const result=run()
  assert.equal(result.status,0)
  assert.ok(!result.stdout.includes(token))
  const [s]=JSON.parse(result.stdout).sites
  assert.equal(s.inline,true)
  const config=doc({base_url:entry.base_url,experimental_bearer_token:token})
  assert.equal(bind([s],config)[0].key,token)
  assert.equal(bind([{...s,disabled:true}],config)[0].key,'')
  writeFileSync(file,'experimental_bearer_token="'+token)
  const bad=run()
  assert.notEqual(bad.status,0)
  assert.ok(!(bad.stdout+bad.stderr).includes(token))
})
