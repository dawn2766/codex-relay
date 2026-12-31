import test from 'node:test'
import assert from 'node:assert/strict'
import {Availability} from '../src/availability.mjs'

const a={id:'north',key:'fixture',baseUrl:'https://north.test/v1'}
test('only explicit route rejections are retained and only for the same binding',()=>{
  let now=1000
  const routes=new Availability(()=>now)
  const list=()=>routes.paused('gpt-6','/responses')
  routes.mark(a,'gpt-6','/responses',300)
  routes.sync([{...a}])
  assert.deepEqual(list(),[{id:'north',until:1300}])
  assert.deepEqual(routes.paused('other','/responses'),[])
  assert.deepEqual(routes.paused('gpt-6','/responses/compact'),[])
  now+=300
  assert.deepEqual(list(),[])
  for(const replacement of [{...a,key:'new'},{...a,baseUrl:'https://other.test/v1'},{...a,key:''}]){
    routes.mark(a,'gpt-6','/responses',60)
    routes.sync([replacement])
    assert.deepEqual(list(),[])
  }
})

test('changing compaction mode clears only that site’s compaction cooldowns',()=>{
  const routes=new Availability(()=>1000)
  const b={...a,id:'south',baseUrl:'https://south.test/v1'}
  const compact='/responses/compact'
  const separate={...a,compactEndpoint:true}
  routes.mark(a,'gpt-6','/responses',300)
  routes.mark(a,'gpt-6',compact,60)
  routes.mark(a,'other',compact,60)
  routes.mark(b,'gpt-6',compact,120)
  routes.sync([{...a,compactEndpoint:false},b])
  assert.equal(routes.paused('gpt-6',compact).length,2)
  routes.sync([separate,b])
  assert.deepEqual(routes.paused('gpt-6',compact),[{id:'south',until:1120}])
  assert.deepEqual(routes.paused('other',compact),[])
  routes.mark(separate,'other',compact,60)
  routes.sync([separate,b])
  assert.deepEqual(routes.paused('other',compact),[{id:'north',until:1060}])
  routes.sync([a,b])
  assert.deepEqual(routes.paused('other',compact),[])
  assert.deepEqual(routes.paused('gpt-6','/responses'),[{id:'north',until:1300}])
})
