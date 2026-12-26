import test from 'node:test'
import assert from 'node:assert/strict'
import {Availability} from '../src/availability.mjs'

const site={id:'north',key:'fixture',baseUrl:'https://north.test/v1'}
test('cache refusal is scoped to one binding, model and path, and expires without a probe',()=>{
  let now=1000
  const routes=new Availability(()=>now)
  const run=(s=site,model='gpt-6',path='/responses')=>routes.begin(s,model,path)
  const first=run()
  assert.ok(first.acceptsCacheKey)
  first.rejectCacheKey()
  first.finish('ok')
  routes.sync([{...site}])
  assert.equal(run({...site}).acceptsCacheKey,false)
  assert.ok(run(site,'gpt-5').acceptsCacheKey)
  assert.ok(run(site,'gpt-6','/responses/compact').acceptsCacheKey)
  now+=900
  assert.ok(run().acceptsCacheKey)
  run().rejectCacheKey()
  assert.ok(run({...site,key:'replacement'}).acceptsCacheKey)
})
test('no synthetic probe, half-open admits one real request and success restores priority',()=>{
  let now=1000
  const a=new Availability(()=>now)
  const run=()=>a.begin(site,'gpt-6','/responses')
  run().finish('failed',500)
  run().finish('failed',502)
  assert.equal(run(),null)
  assert.deepEqual(a.paused('gpt-6','/responses'),[{id:site.id,until:1030}])
  now+=30
  const probe=run()
  assert.equal(run(),null)
  probe.finish('cancel')
  run().finish('ok')
  assert.deepEqual(a.paused('gpt-6','/responses'),[])
  const older=run(),newer=run()
  newer.finish('ok')
  older.finish('failed',401)
  assert.ok(run())
})
test('rate limit, priority changes, manual choice and configuration invalidation',()=>{
  const a=new Availability(()=>2000)
  const run=()=>a.begin(site,'gpt-6','/responses')
  run().finish('failed',429,'20')
  a.sync([{id:'other'},site])
  assert.equal(a.paused('gpt-6','/responses')[0].until,2020)
  assert.equal(run(),null)
  a.begin(site,'gpt-6','/responses',true).finish('ok')
  run().finish('failed',503,'99999')
  assert.equal(a.paused('gpt-6','/responses')[0].until,2900)
  a.sync([{...site,key:'replaced'}])
  assert.ok(run())
})
