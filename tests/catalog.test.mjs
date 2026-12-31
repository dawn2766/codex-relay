import test from 'node:test'
import assert from 'node:assert/strict'
import {ModelCatalog} from '../src/catalog.mjs'

const client={'chatgpt-account-id':'fixture',originator:'Codex Desktop',authorization:'Bearer fixture'}
const site={id:'site',baseUrl:'https://site.test/v1',key:'endpoint-key'}
const name='x-models-etag'

test('site refresh hints never invalidate the native picker when no aliases were added',()=>{
  const catalog=new ModelCatalog()
  catalog.sync({providers:[site]})
  const paid={[name]:'"endpoint"'}
  catalog.hint(paid,false,client)
  assert.equal(paid[name],undefined)
  const native={[name]:'"native"'}
  catalog.hint(native,true,client)
  assert.equal(native[name],'"native"')
  assert.equal(catalog.needsList(client),false)
})

test('rewritten catalog clears stale representation metadata and retains native model capabilities',()=>{
  const catalog=new ModelCatalog()
  const model={slug:'gpt-6',visibility:'list',context_window:120000,auto_compact_token_limit:90000,
    comp_hash:'fixture',input_modalities:['text','image'],supports_parallel_tool_calls:true}
  catalog.sync({providers:[{...site,models:[model.slug]}]})
  const stale=['content-length','content-encoding','content-md5','content-digest','digest','last-modified']
  const remote={headers:{etag:'"official"',...Object.fromEntries(stale.map(h=>[h,'stale']))}}
  catalog.merge(remote,{models:[model]},client)
  for(const header of stale)assert.equal(remote.headers[header],undefined)
  const [native,alias]=JSON.parse(remote.bytes).models
  assert.deepEqual(native,model)
  for(const key of Object.keys(model).filter(k=>k!=='slug'))assert.deepEqual(alias[key],model[key])
  const paid={[name]:'"endpoint"'}
  catalog.hint(paid,false,client)
  assert.equal(paid[name],remote.headers.etag)
})
