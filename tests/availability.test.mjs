import test from 'node:test'
import assert from 'node:assert/strict'
import {Availability} from '../src/availability.mjs'

const site={id:'north',key:'fixture',baseUrl:'https://north.test/v1'}
test('no synthetic probe, half-open admits one real request and success restores priority',()=>{
  let now=1000
  const a=new Availability(()=>now)
  const run=()=>a.begin(site,'gpt-6','/responses')
  run()('failed',500)
  run()('failed',502)
  assert.equal(run(),null)
  assert.deepEqual(a.paused('gpt-6','/responses'),[{id:site.id,until:1030}])
  now+=30
  const probe=run()
  assert.equal(run(),null)
  probe('cancel')
  run()('ok')
  assert.deepEqual(a.paused('gpt-6','/responses'),[])
  const older=run(),newer=run()
  newer('ok')
  older('failed',401)
  assert.ok(run())
})
test('rate limit, priority changes, manual choice and configuration invalidation',()=>{
  const a=new Availability(()=>2000)
  const run=()=>a.begin(site,'gpt-6','/responses')
  run()('failed',429,'20')
  a.sync([{id:'other'},site])
  assert.equal(a.paused('gpt-6','/responses')[0].until,2020)
  assert.equal(run(),null)
  a.begin(site,'gpt-6','/responses',true)('ok')
  run()('failed',503,'99999')
  assert.equal(a.paused('gpt-6','/responses')[0].until,2900)
  a.sync([{...site,key:'replaced'}])
  assert.ok(run())
})
