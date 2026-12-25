import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {bind,discover} from '../src/discover.mjs'

const entry={base_url:'https://example.org/v1/',wire_api:'responses',env_key:'TEST_API_KEY'}
const doc=s=>({model_providers:{demo:s}})
const raw=doc(entry)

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
