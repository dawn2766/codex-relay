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
  for(const [a,b,expected] of [[6,3,[]],[5,20,[300]],[4,3,[300]],[80,2,[10080]],[80,1,[10080]],
    [5,2,[300,10080]],[null,2,[10080]],[6,null,[]],[88,50,[]]]) {
    const q=new Quota(()=>now)
    q.configure(DEFAULT_RESERVE)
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
  q.switchAccount('')
  q.configure()
  const invalid=sample(2,-1,1000)
  invalid.rateLimits.primary.windowDurationMins=60
  q.update(invalid)
  assert.equal(q.decision('acct'),null)
  assert.equal(q.canRoute('acct'),false)
})

test('a partial poll preserves an independent reserve without renewing its authorization',()=>{
  let now=1000
  const q=new Quota(()=>now)
  q.configure()
  q.update(sample(50,2,now))
  now+=160
  q.update(sample(40,null,now))
  assert.deepEqual(q.decision('acct').triggered,[10080])
  assert.equal(q.canRoute('acct'),true)
  now+=21
  q.update(sample(39,null,now))
  assert.equal(q.decision('acct'),null)
  assert.equal(q.canRoute('acct'),false)
  assert.equal(q.status().pending,true)
  assert.deepEqual(q.status().windows.map(w=>w.mins),[300])
  q.update(sample(38,50,now))
  assert.equal(q.canRoute('acct'),true)
  assert.equal(q.status().pending,false)
  assert.equal(q.decision('acct'),null)
})

test('after idle, a valid refresh completing in time protects the very first request',async t=>{
  let now=10000,calls=0
  const q=new Quota(()=>now)
  q.configure()
  q.update(sample(4,80,now))
  now+=960
  const usage=Promise.withResolvers()
  const watcher=monitor(q,'unused',()=>{},async(_,identify)=>{
    calls++
    identify('acct')
    return usage.promise
  })
  t.after(()=>watcher.close())
  const arrivals=Array.from({length:8},()=>watcher.prepare('acct'))
  assert.equal(calls,1)
  assert.equal(q.canRoute('acct'),false)
  usage.resolve(sample(4,79,now))
  await Promise.all(arrivals)
  assert.equal(q.canRoute('acct'),true)
  assert.equal(q.decision('acct').reason,'reserve')
  assert.equal(q.canRoute('other'),false)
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

test('returning to the panel checks each meter once, without restarting idle polls',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  let now=10000,reads=0
  const q=new Quota(()=>now)
  const w=monitor(q,'fixture',()=>{},async()=>{reads++;return sample(60,40,now)})
  t.after(()=>w.close())
  await w.refresh()
  now+=29
  await w.request(false)
  assert.equal(reads,1)
  // The weekly reading is still 30 seconds old despite a live 5h update.
  now++
  q.observeHeaders('acct','gpt-6',headers(46,10200))
  await Promise.all([w.request(false),w.request(false)])
  assert.equal(reads,2)
  now+=120
  t.mock.timers.tick(10000)
  assert.equal(reads,2)
  now+=900
  await w.request(false)
  assert.equal(reads,3)
  assert.equal(q.status().windows.length,2)
  now+=120
  t.mock.timers.tick(10000)
  assert.equal(reads,3)
})

test('a panel check joins startup and dispatch, and only usage completes it',async t=>{
  const q=new Quota(()=>10000)
  q.configure()
  const usage=Promise.withResolvers()
  let reads=0,identity
  const changes=[]
  const w=monitor(q,'fixture',()=>changes.push(w.check),(_,identify)=>{
    reads++
    identity=identify
    return usage.promise
  })
  t.after(()=>w.close())
  const pending=[w.refresh(),w.request(false),w.request(true),w.prepare('acct')]
  identity('acct')
  assert.equal(reads,1)
  assert.deepEqual(changes,[{id:1},{id:1}])
  usage.resolve(sample(3,42,10000))
  await Promise.all(pending)
  assert.deepEqual(w.check,{id:1,finished:10000,ok:true})
  assert.equal(q.decision('acct').reason,'reserve')
  await w.request(true)
  assert.equal(reads,2)
  assert.deepEqual(w.check,{id:2,finished:10000,ok:true})
})

test('panel checks retry on reset, throttle failures and never report empty usage as success',async t=>{
  let now=4000,reads=0
  const q=new Quota(()=>now)
  const w=monitor(q,'fixture',()=>{},async()=>{
    reads++
    if(reads===2)throw Error('offline')
    const result=sample(50,40,now)
    if(reads===1)result.rateLimits.primary.resetsAt=now+2
    if(reads===3)return sample(null,null,now)
    if(reads===4)return sample(50,40,now-1000)
    return result
  })
  t.after(()=>w.close())
  await w.refresh()
  now+=2
  await w.request(false)
  assert.deepEqual(w.check,{id:1,finished:now,ok:false})
  await w.request(false)
  assert.equal(reads,2)
  for(const id of [2,3]) {
    await w.request(true)
    assert.deepEqual(w.check,{id,finished:now,ok:false})
    assert.equal(q.updated,4000)
  }
  await w.request(true)
  assert.deepEqual(w.check,{id:4,finished:now,ok:true})
  assert.equal(q.updated,now)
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

test('a healthy turn never waits for routine polling, and simultaneous cold starts have a bounded wait',
  {timeout:2500},async t=>{
  const q=new Quota(()=>5000)
  q.configure()
  const deferred=Promise.withResolvers()
  let calls=0
  const w=monitor(q,'unused',()=>{},()=>{calls++;return deferred.promise},20)
  t.after(()=>w.close())
  const cold=w.refresh()
  await Promise.all([w.prepare('acct'),w.prepare('acct')])
  assert.equal(calls,1)
  assert.equal(q.decision('acct'),null)
  deferred.resolve(sample(50,30,5000))
  await cold
  const next=Promise.withResolvers()
  const other=monitor(q,'unused',()=>{},()=>next.promise,5000)
  t.after(()=>other.close())
  const polling=other.refresh()
  await other.prepare('acct')
  next.resolve(sample(4,20,5000))
  await polling
  assert.equal(q.decision('acct').reason,'reserve')
})

test('automatic requests wait up to ten seconds without cancelling the quota read',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const q=new Quota(()=>5000)
  q.configure()
  const usage=Promise.withResolvers()
  let reads=0,finished=false
  const watcher=monitor(q,'unused',()=>{},()=>{reads++;return usage.promise})
  t.after(()=>watcher.close())
  const first=watcher.prepare('acct').then(()=>{finished=true})
  t.mock.timers.tick(9999)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(finished,false)
  t.mock.timers.tick(1)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(finished,true)
  await first
  assert.equal(q.canRoute('acct'),false)
  const retry=watcher.prepare('acct')
  usage.resolve(sample(80,70,5000))
  await retry
  assert.equal(reads,1)
  assert.equal(q.canRoute('acct'),true)
})

test('verified workspace unlocks only its own fixed route before slow usage RPC completes',
  {timeout:2500},async t=>{
  const q=new Quota(()=>5000)
  const usage=Promise.withResolvers()
  const w=monitor(q,'unused',()=>{},async(_,identify)=>{identify('acct');return usage.promise})
  t.after(()=>w.close())
  const polling=w.refresh()
  assert.equal(await w.verify('acct'),true)
  assert.equal(await w.verify('another'),false)
  assert.equal(q.decision('acct'),null)
  usage.reject(new Error('usage temporarily unavailable'))
  await polling
  assert.equal(await w.verify('acct'),true)
  assert.equal(q.decision('acct'),null)
})

test('closing the monitor releases pending identity checks and rejects late confirmations',async()=>{
  const q=new Quota(()=>5000)
  const pending=Promise.withResolvers()
  const w=monitor(q,'unused',()=>{},async(_,identify)=>{
    await pending.promise
    identify('acct')
    return sample(5,20,5000)
  })
  const verifying=w.verify('acct')
  w.close()
  assert.equal(await verifying,false)
  pending.resolve()
  await w.refresh()
  assert.equal(q.verified('acct'),false)
})

test('conflicting or incomplete identity invalidates approval even after a concurrent live event',()=>{
  for(const result of [{login:'chatgpt'},{...sample(4,20,1000),accountId:'another'}]) {
    const q=new Quota(()=>1000)
    q.update(sample(50,30,1000))
    const v=q.version
    q.observeHeaders('acct','gpt-6',headers(99))
    q.update(result,v)
    assert.equal(q.verified('acct'),false)
    assert.equal(q.verified('another'),false)
  }
})

const headers=(used,reset=1200)=>({
  'x-codex-primary-used-percent':String(used),
  'x-codex-primary-window-minutes':'300',
  'x-codex-primary-reset-at':String(reset)
})
test('live readings win over older polls without silently renewing identity',()=>{
  let now=1000
  const q=new Quota(()=>now)
  q.configure()
  q.update(sample(6,40,now))
  const poll=q.version
  assert.equal(q.observeHeaders('other','gpt-6',headers(99)),false)
  q.observeHeaders('acct','gpt-6',headers(96))
  q.update(sample(10,55,now),poll)
  assert.deepEqual(q.decision('acct').triggered,[300])
  q.observeHeaders('acct','gpt-6',headers(94))
  assert.equal(q.windows.find(w=>w.mins===300).used,96)
  now=1200
  q.observeHeaders('acct','gpt-6',headers(3,1600))
  assert.equal(q.decision('acct'),null)
  assert.equal(q.observeHeaders('acct','gpt-6',headers(99,1200)),false)
  now=1301
  q.observeHeaders('acct','gpt-6',headers(97,1600))
  assert.equal(q.verified('acct'),false)
  q.update({...sample(30,70,now),accountId:'new'})
  assert.equal(q.verified('new'),true)
  assert.equal(q.observeHeaders('acct','gpt-6',headers(99,1600)),false)
  assert.equal(q.decision('new'),null)
})
test('concurrent live readings supersede only their own window in a poll',()=>{
  const q=new Quota(()=>1000)
  q.configure()
  q.update(sample(18,3,1000))
  const poll=q.version
  q.observeHeaders('acct','gpt-6',headers(94))
  q.update(sample(35,2,1000),poll)
  assert.deepEqual(q.windows.map(w=>w.used),[94,98])
  assert.deepEqual(q.decision('acct').triggered,[10080])
})

test('polled model limits refresh only an explicitly identified model and never mask account usage',()=>{
  let now=1000
  const q=new Quota(()=>now)
  q.configure()
  q.update(sample(60,60,now))
  const poll=q.version
  q.observeEvent('acct','gpt-6',{type:'codex.rate_limits',metered_limit_name:'codex_special',
    rate_limits:{primary:{window_minutes:300,used_percent:96,reset_at:1500}}})
  const data=sample(60,2,now)
  data.rateLimitsByLimitId={codex_special:{primary:{windowDurationMins:300,usedPercent:10,resetsAt:1500}}}
  q.update(data,poll)
  assert.deepEqual(q.decision('acct','gpt-5').triggered,[10080])
  assert.equal(q.models.get('gpt-6').windows[0].used,96)
  now+=181
  data.rateLimitsByLimitId.codex_special.primary.usedPercent=97
  q.update({...sample(50,50,now),rateLimitsByLimitId:data.rateLimitsByLimitId})
  assert.equal(q.decision('acct','gpt-6')?.scoped,true)
  assert.equal(q.decision('acct','gpt-5'),null)
})

test('expired missing readings for a disabled reserve do not trigger a poll every tick',async t=>{
  let now=5000,calls=0
  const q=new Quota(()=>now)
  q.configure({fiveHour:5,week:0})
  q.update(sample(60,30,now))
  const w=monitor(q,'fake',()=>{},async()=>{calls++;return sample(60,null,now)})
  t.after(()=>w.close())
  now+=181
  await w.refresh()
  for(let i=0;i<8;i++) {
    now+=10
    await w.prepare('acct')
  }
  assert.equal(calls,1)
})

test('independent window freshness, unknown limits and malformed percentages',()=>{
  let now=1000
  const q=new Quota(()=>now)
  q.configure()
  q.update(sample(8,2,now))
  for(const bad of ['','100.3','-10','98x','Infinity','1e2']) {
    assert.equal(q.observeHeaders('acct','gpt-6',headers(bad)),false)
  }
  now+=100
  q.observeHeaders('acct','gpt-6',headers(92))
  assert.deepEqual(q.decision('acct').triggered,[10080])
  now+=81
  assert.equal(q.decision('acct'),null)
})
test('only a specifically identified model limit affects that model',()=>{
  const q=new Quota(()=>1000)
  q.configure()
  q.update(sample(90,40,1000))
  const h={'x-codex-active-limit':'codex_special','x-codex-special-primary-used-percent':'95.1',
    'x-codex-special-primary-window-minutes':'300','x-codex-special-primary-reset-after-seconds':'60'}
  assert.equal(q.observeHeaders('acct','gpt-6',h),true)
  assert.equal(q.decision('acct','gpt-6').scoped,true)
  assert.equal(q.decision('acct','gpt-6').until,1060)
  assert.equal(q.decision('acct','gpt-5'),null)
  q.denied('acct',1090,'gpt-6')
  assert.equal(q.decision('acct','gpt-5'),null)
  assert.equal(q.decision('acct','gpt-6').reason,'exhausted')
  q.observeEvent('acct','gpt-5',{type:'codex.rate_limits',metered_limit_name:'codex_other',
    rate_limits:{secondary:{window_minutes:10080,used_percent:98,reset_at:1900}}})
  assert.equal(q.decision('acct','gpt-5').scoped,true)
  assert.equal(q.decision('acct'),null)
})
test('repeated refusal without percentages stays local to a recently denied model',()=>{
  let now=1000
  const q=new Quota(()=>now)
  q.update(sample(80,40,now))
  q.denied('acct',1900,'gpt-6','codex_special')
  now+=10
  q.denied('acct',1800,'gpt-6')
  assert.equal(q.decision('acct','gpt-6')?.until,1800)
  assert.equal(q.decision('acct','gpt-5'),null)
  assert.equal(q.blocked('acct'),false)
  now+=300
  q.denied('acct',1700,'gpt-6')
  assert.equal(q.blocked('acct'),true,'expired associations do not scope an unknown refusal')
})
test('a new active meter without percentages retires the previous model limit and permits a matching poll',()=>{
  const q=new Quota(()=>1000)
  q.configure()
  q.update(sample(80,40,1000))
  q.denied('acct',1900,'gpt-6','codex_old')
  const headers={'x-codex-active-limit':'codex_new'}
  assert.equal(q.observeHeaders('other','gpt-6',headers),false)
  assert.equal(q.decision('acct','gpt-6')?.scoped,true)
  assert.equal(q.observeHeaders('acct','gpt-6',headers),true)
  assert.equal(q.decision('acct','gpt-6'),null)
  q.update({...sample(80,40,1000),rateLimitsByLimitId:{codex_new:sample(1,60,1000).rateLimits}})
  assert.equal(q.decision('acct','gpt-6'),null,'ignore a mismatched limit ID')
  const limit={...sample(1,60,1000).rateLimits,limitId:'codex_new'}
  q.update({...sample(80,40,1000),rateLimitsByLimitId:{codex_new:limit}})
  assert.equal(q.decision('acct','gpt-6')?.scoped,true)
  assert.equal(q.decision('acct','gpt-5'),null)
})
test('an explicit return to the shared meter supersedes an old model binding',()=>{
  const q=new Quota(()=>1000)
  q.configure()
  q.update(sample(90,40,1000))
  q.observeHeaders('acct','gpt-6',{'x-codex-active-limit':'codex_special',
    'x-codex-special-primary-used-percent':'42','x-codex-special-primary-window-minutes':'300'})
  q.observeHeaders('acct','gpt-6',{'x-codex-active-limit':'codex'})
  q.denied('acct',1110,'gpt-6')
  assert.equal(q.decision('acct','gpt-5')?.reason,'exhausted')
  assert.equal(q.models.has('gpt-6'),false)
})
test('foreground skips redundant polls when response readings stay fresh',async t=>{
  let now=20000,calls=0
  const q=new Quota(()=>now)
  q.configure()
  const watcher=monitor(q,'fake',()=>{},async()=>{calls++;return sample(6,41,now)})
  t.after(()=>watcher.close())
  await watcher.prepare('acct')
  for(let i=0;i<8;i++) {
    now+=15
    q.observeHeaders('acct','gpt-6',{...headers(94,20200),'x-codex-secondary-window-minutes':'10080',
      'x-codex-secondary-used-percent':'59','x-codex-secondary-reset-at':'20900'})
    await watcher.prepare('acct')
  }
  assert.equal(calls,1)
  now+=80
  await watcher.prepare('acct')
  assert.equal(calls,2)
})

test('fixed routes avoid frequent near-reserve polls while automatic requests still refresh',async t=>{
  let now=5000,calls=0
  const q=new Quota(()=>now)
  q.configure()
  const w=monitor(q,'fixture',()=>{},async()=>{calls++;return sample(6,40,now)})
  t.after(()=>w.close())
  await w.refresh()
  for(let i=0;i<11;i++){now+=10;w.active()}
  assert.equal(calls,1)
  now+=10
  w.active()
  assert.equal(calls,2)
  await w.refresh()
  now+=15
  await w.prepare('acct','gpt-6')
  assert.equal(calls,3)
  await w.refresh()
  assert.equal(calls,4)
})
