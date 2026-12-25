import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Quota,monitor,DEFAULT_RESERVE} from '../src/quota.mjs'

function sample(left5,left7,now,allowed=true) {
  const window=(left,minutes,delay)=>left==null ? null :
    {windowDurationMins:minutes,usedPercent:100-left,resetsAt:now+delay}
  return {accountId:'acct',ordinaryUsageAllowed:allowed,
    rateLimits:{limitId:'codex',primary:window(left5,300,200),secondary:window(left7,10080,900)}}
}

test('reserve is inclusive on either window, even with ordinary usage still allowed',()=>{
  let now=1000
  const q=new Quota(()=>now)
  q.configure(DEFAULT_RESERVE)
  for(const [a,b,expected] of [[6,3,[]],[5,20,[300]],[4,3,[300]],[80,2,[10080]],[80,1,[10080]],
    [5,2,[300,10080]],[null,2,[10080]],[6,null,[]],[88,50,[]]]) {
    q.update(sample(a,b,now))
    assert.deepEqual(q.decision('acct')?.triggered??[],expected)
    assert.equal(q.decision('other'),null)
    assert.equal(q.status().reason,expected.length?'reserve':undefined)
  }
})

test('actual exhaustion overrides a zero reserve and clears only on recovery',()=>{
  const q=new Quota(()=>1200)
  q.configure({fiveHour:0,week:0})
  q.update(sample(0,0,1200,true))
  assert.equal(q.decision('acct'),null)
  q.update(sample(0,5,1200,false))
  assert.equal(q.decision('acct').reason,'exhausted')
  q.update(sample(5,1,1200,true))
  assert.equal(q.decision('acct'),null)
  q.configure({fiveHour:0,week:1})
  assert.deepEqual(q.decision('acct').triggered,[10080])
})

test('reset of one window does not remove protection on the other',()=>{
  let now=1000
  const q=new Quota(()=>now)
  q.configure()
  const info=sample(5,2,now)
  info.rateLimits.primary.resetsAt=now+15
  q.update(info)
  now+=15
  assert.deepEqual(q.decision('acct').triggered,[10080])
  now+=166
  assert.equal(q.decision('acct'),null)
  q.update(sample(6,3,now))
  assert.equal(q.decision('acct'),null)
})

test('custom percentages, unrecognized windows and invalid readings',()=>{
  const q=new Quota(()=>1000)
  q.configure({fiveHour:10,week:0})
  q.update(sample(10,1,1000))
  assert.deepEqual(q.decision('acct').triggered,[300])
  q.configure({fiveHour:-1,week:120})
  assert.equal(q.decision('acct'),null)
  q.configure()
  const invalid=sample(2,-1,1000)
  invalid.rateLimits.primary.windowDurationMins=60
  q.update(invalid)
  assert.equal(q.decision('acct'),null)
})

test('first request joins startup poll and reset boundary is refreshed, including after idle',async t=>{
  let now=4000,calls=0
  const q=new Quota(()=>now)
  q.configure()
  const reader=async()=>{
    ++calls
    await Promise.resolve()
    return sample(calls===1?5:60,15,now)
  }
  const w=monitor(q,'unused',()=>{},reader)
  t.after(()=>w.close())
  await Promise.all([w.refresh(),w.prepare('acct'),w.prepare('acct')])
  assert.equal(calls,1)
  assert.equal(q.decision('acct').reason,'reserve')
  now+=200
  await w.prepare('acct')
  assert.equal(calls,2)
  assert.equal(q.decision('acct'),null)
  now+=900
  await w.prepare('acct')
  assert.equal(calls,3)
})

test('closed monitor and old account polls do not overwrite a newer reading',async()=>{
  const q=new Quota(()=>5000)
  q.configure()
  const w=monitor(q,'unused',()=>assert.fail('notified after close'),async()=>sample(4,40,5000))
  const pending=w.refresh()
  w.close()
  await pending
  assert.equal(q.decision('acct'),null)
})
