import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// Even an account-only app-server refreshes /models on startup. A private
// catalog prevents these short-lived helpers from replacing the desktop cache.
const accountCatalog='model_catalog_json='+JSON.stringify(join(import.meta.dirname,'account-models.json'))

// Use the logged-in app server's public RPC. Never open auth.json, the keyring,
// or a session database. A short-lived client also picks up account changes.
export function readLimits(executable,identity) {
  return readAccount(executable,identity,false)
}

// Only the explicit subscription connection test needs authentication.
// A CLI override leaves a user's selected third-party provider untouched.
export function subscriptionAuth(executable) {
  return readAccount(executable,null,true)
}

function readAccount(executable,identity,probe) {
  return new Promise((resolve, reject) => {
    const args=['app-server','--stdio','-c',accountCatalog]
    if(probe)args.push('-c','model_provider="openai"')
    const proc = spawn(executable, args, {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, RUST_LOG: 'off' }
    })
    const input = createInterface({input:proc.stdout})
    const timer = setTimeout(() => finish(), probe?9000:18000)
    let closed=false,workspace
    function finish(result) {
      if (closed) return
      closed = true
      clearTimeout(timer)
      input.close()
      proc.stdin.end()
      if (proc.exitCode === null) {
        const kill = setTimeout(() => proc.kill(), 2000)
        kill.unref()
        proc.once('exit', () => clearTimeout(kill))
      }
      if (result?.login || result?.accountId && result?.rateLimits) resolve(result)
      else reject(new Error('rate_limits_unavailable'))
    }
    const send = (method, id, params) => proc.stdin.write(JSON.stringify({method,id,params})+'\n')
    proc.on('error', () => finish())
    proc.on('exit', () => finish())
    proc.stdin.on('error', () => finish())
    input.on('line', line => {
      if (closed) return
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if (msg.id === 1 && msg.result) {
        send('initialized')
        send('account/read', 2, {refreshToken:false})
      } else if(msg.id===2 && msg.result && Object.hasOwn(msg.result,'account')) {
        const type=msg.result.account?.type
        if(type!=='chatgpt')return finish({login:type?'api':'signedOut'})
        workspace=msg.result.workspaceRouting?.chatgptAccountId
        if(probe)return send('getAuthStatus',4,{includeToken:true,refreshToken:false})
        if(typeof workspace==='string' && workspace)identity?.(workspace)
        send('account/rateLimits/read',3,{})
      } else if(probe && msg.id===4) {
        const auth=msg.result
        if(!workspace || auth?.authMethod!=='chatgpt' || !auth.authToken)return finish()
        finish({login:'chatgpt',accountId:workspace,token:auth.authToken})
      } else if(msg.id===3) {
        // Some older app servers only supply the workspace in this RPC.
        // A failed usage read does not invalidate a separate identity read.
        if(!msg.result)return finish(workspace?undefined:{login:'chatgpt'})
        const {accountId}=msg.result
        if(workspace && accountId && accountId!==workspace)return finish({login:'chatgpt'})
        if(workspace && !msg.result.rateLimitsByLimitId?.codex && !msg.result.rateLimits)return finish()
        finish({...msg.result,accountId:accountId||workspace,login:'chatgpt'})
      }
      else if (msg.error)finish()
    })
    send('initialize', 1, {clientInfo:{name:'codex_relay',title:'CodexRelay',version:'1.22.0'}})
  })
}

const epoch = () => Math.floor(Date.now()/1000)
const windowInfo = w => w && Number.isFinite(w.usedPercent) && w.usedPercent>=0 && w.usedPercent<=100
  && [300,10080].includes(w.windowDurationMins) ? {
  used:w.usedPercent, reset:Number.isSafeInteger(w.resetsAt) && w.resetsAt>0 && w.resetsAt<253402300800 ? w.resetsAt : 0, mins:w.windowDurationMins
} : null

// A generic 429 is not evidence of subscription exhaustion.
export function limitError(payload, now = epoch()) {
  const e = payload?.response?.error ?? payload?.error ?? payload
  if (![e?.code, e?.type].some(x => ['usage_limit_reached','usage_limit_exceeded'].includes(x)))
    return null
  const reset = Number(e.resets_at ?? e.reset_at)
  const delay = Number(e.resets_in_seconds)
  if (reset > now && reset < now+9*86400) return Math.ceil(reset)
  return now + (delay > 0 && delay < 9*86400 ? Math.ceil(delay) : 60)
}

export const DEFAULT_RESERVE = Object.freeze({fiveHour:5,week:2})
const percent = value => Number.isInteger(value) && value>=0 && value<=99 ? value : 0

const FRESH = 180
const recentlyDenied=(limit,now)=>limit?.until>now && limit.deniedAt<=now && limit.deniedAt>now-300
const normalizeId = name => typeof name === 'string' && /^[\w-]{1,80}$/.test(name)
  ? name.toLowerCase().replaceAll('_','-') : ''
function number(value) {
  if (typeof value==='number') return value
  return typeof value==='string' && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN
}

function reading(used,mins,absolute,delay,now) {
  let reset=number(absolute)
  if (!Number.isSafeInteger(reset) || !reset) {
    const seconds=number(delay)
    reset=Number.isSafeInteger(seconds) && seconds>=0 ? now+seconds : 0
  }
  if(reset && (reset<=now || reset>now+9*86400))return null
  return windowInfo({usedPercent:number(used),windowDurationMins:number(mins),resetsAt:reset})
}

// Keep each window's own timestamp. A 5h-only response cannot prolong a weekly
// decision. Late replies from a concurrent call cannot undo a newer reading.
function merge(old,rows,now,{liveVersion=0,pollVersion=Infinity}) {
  // A partial poll cannot erase the other window. Retain its timestamp,
  // even when stale, so a missing reading cannot masquerade as recovery.
  const slots=new Map(old.filter(w=>w.seen<=now && (!w.reset || w.reset>now)).map(w=>[w.mins,w]))
  for(const w of rows) {
    if(!w || w.reset && w.reset<=now)continue
    const prev=slots.get(w.mins)
    // A newer response wins only for the window it actually reported.
    if(prev?.liveVersion>pollVersion)continue
    if(prev && now-prev.seen<FRESH) {
      const delta=w.reset && prev.reset ? w.reset-prev.reset : 0
      if(delta < -60 && liveVersion)continue
      if(delta<=60 && prev.used>w.used && (liveVersion || (prev.liveVersion && now-prev.seen<60)))continue
    }
    slots.set(w.mins,{...w,reset:w.reset || prev?.reset || 0,seen:now,liveVersion})
  }
  return [...slots.values()]
}

export class Quota {
  constructor(now = epoch) {
    this.now = now
    this.account = ''
    this.login='unknown'
    this.verifiedAccount = ''
    this.verifiedAt = 0
    this.windows = []
    this.models = new Map()
    this.updated = 0
    this.until = 0
    this.deniedAt = 0
    this.version = 0
    this.configure({fiveHour:0,week:0})
  }
  configure(reserve=DEFAULT_RESERVE) {
    this.reserve={300:percent(reserve.fiveHour),10080:percent(reserve.week)}
  }
  cutoff(w) { return this.reserve[w.mins] ?? 0 }
  live(w) { return (!w.reset || w.reset>this.now()) && w.seen<=this.now() && this.now()-w.seen<FRESH }
  canRoute(account,model) {
    if(!this.reserve[300] && !this.reserve[10080])return true
    if(!this.verified(account))return false
    if(this.decision(account,model))return true
    // Unknown is not the same as replenished. A stale reading can neither
    // authorize a paid route nor release a previously protected window.
    return this.windows.some(w=>this.live(w)) &&
      this.windows.every(w=>!this.cutoff(w) || this.live(w))
  }
  near() {
    return this.windows.some(w=>this.live(w) && this.cutoff(w)>0 &&
      100-w.used <= this.cutoff(w)+(w.mins===300?10:3))
  }
  decision(account,model) {
    if(!account || account!==this.account) return null
    if(this.blocked(account)) return {reason:'exhausted',until:this.until}
    // A model-specific limit can only restrict its own requests. It cannot
    // waive an account-wide limit or authorize spending for other models.
    const scoped=this.models.get(model)
    if(recentlyDenied(scoped,this.now()))
      return {reason:'exhausted',until:scoped.until,scoped:true}
    const low=rows=>rows.filter(w=>this.live(w) && this.cutoff(w)>0 && 100-w.used<=this.cutoff(w))
    const shared=low(this.windows)
    const hit=shared.length?shared:low(scoped?.windows??[])
    if(!hit.length)return null
    return {reason:'reserve',until:Math.max(...hit.map(w=>Math.min(w.reset || Infinity,w.seen+FRESH))),
      triggered:hit.map(w=>w.mins),scoped:!shared.length}
  }
  switchAccount(account) {
    if(account===this.account)return
    this.account=account
    this.models.clear()
    this.updated=this.deniedAt=this.until=this.verifiedAt=0
    this.windows=[]
    this.verifiedAccount=''
  }
  verified(account) {
    const age=this.now()-this.verifiedAt
    return !!account && account===this.verifiedAccount && age>=0 && age<300
  }
  identify(account) {
    this.switchAccount(account)
    this.login='chatgpt'
    this.verifiedAccount=account
    this.verifiedAt=this.now()
  }
  update(result, atVersion = this.version) {
    if(result.login) {
      this.login=result.login
      if(result.login!=='chatgpt') {
        this.switchAccount('')
        this.version++
        return
      }
    }
    const r = result.rateLimitsByLimitId?.codex ?? result.rateLimits
    if (!result.accountId || !r || (r.limitId && r.limitId !== 'codex')) {
      // Knowing the sign-in method alone does not establish that this is
      // still the same account. Do not spend against a previous identity.
      if(result.login)this.switchAccount('')
      return
    }
    if(atVersion!==this.version && result.accountId!==this.account) {
      // A concurrent official reply can change usage, never prove identity.
      this.verifiedAccount=''
      return
    }
    this.identify(result.accountId)
    const now = this.now()
    const windows=limit=>[windowInfo(limit.primary),windowInfo(limit.secondary)].filter(Boolean)
    const rows=windows(r).filter(w=>!w.reset || w.reset>now)
    this.windows=merge(this.windows,rows,now,{pollVersion:atVersion})
    // Only refresh model bindings previously established by the official response.
    if(this.models.size) {
      const limits=new Map(Object.entries(result.rateLimitsByLimitId??{}).map(([id,limit])=>[normalizeId(id),limit]))
      for(const entry of this.models.values()) {
        const limit=limits.get(entry.id)
        if(limit && (!limit.limitId || normalizeId(limit.limitId)===entry.id))
          entry.windows=merge(entry.windows,windows(limit),now,{pollVersion:atVersion})
      }
    }
    const hasUsage=rows.length>0
    if(hasUsage)this.updated=now
    if(atVersion!==this.version)return hasUsage // An older poll cannot clear a concurrent refusal.
    const exhausted = rows.filter(w=>w.used>=100)
    if (result.ordinaryUsageAllowed === true) {
      this.until = 0
      this.deniedAt = 0
    } else if (exhausted.length && (result.ordinaryUsageAllowed === false
        || r.rateLimitReachedType === 'rate_limit_reached')) {
      this.until = Math.max(...exhausted.map(w => w.reset || now+60))
      this.deniedAt=now
    } else if (!this.deniedAt) this.until = 0
    return hasUsage
  }
  modelLimit(model,id) {
    const old=this.models.get(model)
    if(old?.id===id)return old
    const entry={id,windows:[]}
    if(!old && this.models.size>=64)this.models.delete(this.models.keys().next().value)
    this.models.set(model,entry)
    return entry
  }
  observe(account,model,id,rows) {
    if(!account || account!==this.account || !id || !rows.some(Boolean))return false
    const now=this.now()
    if(id!=='codex' && (!model || model.length>160))return false
    const liveVersion=++this.version
    if(id==='codex') {
      this.windows=merge(this.windows,rows,now,{liveVersion})
      this.updated=now
    } else {
      const entry=this.modelLimit(model,id)
      entry.windows=merge(entry.windows,rows,now,{liveVersion})
    }
    return true
  }
  observeHeaders(account,model,headers) {
    const now=this.now()
    const active=normalizeId(headers['x-codex-active-limit'])
    // A shared reading can accompany a model-specific reading. Only an
    // explicit active meter replaces the previous model association.
    let changed=false
    if(active && account && account===this.account && model && model.length<=160) {
      if(active==='codex')changed=this.models.delete(model)
      else if(this.models.get(model)?.id!==active) {
        // The new meter may be named before its percentages are available.
        this.modelLimit(model,active)
        changed=true
      }
    }
    for(const id of new Set(['codex',active].filter(Boolean))) {
      const rows=['primary','secondary'].map(slot=>{
        const get=field=>headers['x-'+id+'-'+slot+'-'+field]
        return reading(get('used-percent'),get('window-minutes'),get('reset-at'),get('reset-after-seconds'),now)
      })
      if(this.observe(account,model,id,rows))changed=true
    }
    return changed
  }
  observeEvent(account,model,event) {
    if(event?.type!=='codex.rate_limits')return false
    const id=normalizeId(event.metered_limit_name??event.limit_name??'codex')
    const rows=[event.rate_limits?.primary,event.rate_limits?.secondary].map(w=>
      w && reading(w.used_percent,w.window_minutes,w.reset_at,w.reset_after_seconds,this.now()))
    return this.observe(account,model,id,rows)
  }
  denied(account, until, model, activeLimit) {
    if(this.account && account!==this.account)return
    this.switchAccount(account)
    this.version++
    // A refusal may name the active limit without sending any percentages.
    // Prefer this request's own meter over readings from parallel requests.
    const id=normalizeId(activeLimit)
    const scoped=this.models.get(model)
    let target=this
    if(id && id!=='codex' && model)target=this.modelLimit(model,id)
    else if(!id && (recentlyDenied(scoped,this.now()) || scoped?.windows.some(w=>this.live(w))))target=scoped
    target.deniedAt=this.now()
    target.until=until
  }
  blocked(account) {
    return !!account && account===this.account && recentlyDenied(this,this.now())
  }
  status(model) {
    return {windows:this.windows.filter(w=>this.live(w)).map(({used,mins,reset})=>({used,mins,reset})),
      updated:this.updated,pending:!this.canRoute(this.account,model),until:0,...this.decision(this.account,model)}
  }
}

export function monitor(quota, executable, notify, read=readLimits, waitMs=10000) {
  let inFlight,identity,check,last=0,lastUse=0,lastAuto=-Infinity,closed=false
  async function refresh() {
    if(closed)return
    if (inFlight) return inFlight
    last = quota.now()
    const version = quota.version
    let ok=false
    identity=Promise.withResolvers()
    inFlight = read(executable,account=>{
      if(closed)return
      quota.identify(account)
      identity.resolve()
      notify()
    })
      .then(result => {if(!closed)ok=!!quota.update(result,version)})
      .catch(() => {}) // Keep the original timestamps on failed reads.
      .finally(() => {
        identity.resolve()
        inFlight=null
        if(closed)return
        if(check && !check.finished)check={...check,finished:quota.now(),ok}
        notify()
      })
    return inFlight
  }
  // A panel visit is a one-shot read. It must not restart the idle polling
  // window or let one fresh meter hide a stale one. Join any existing read.
  function request(manual=true) {
    if(closed)return
    if(check && !check.finished)return inFlight
    const now=quota.now()
    if(!manual && !inFlight && !resetDue(now)) {
      if(recent(now,10))return
      if(quota.windows.length && quota.windows.every(w=>quota.live(w) && now-w.seen<30))return
    }
    check={id:(check?.id??0)+1}
    notify()
    return refresh()
  }
  function recent(now,seconds) {return now>=last && now-last<seconds}
  function tick() {
    const now = quota.now()
    // Do not keep starting app servers all week while the PC is idle.
    // The next switchable request joins a fresh poll on return.
    if (now-lastUse >= 600 || quota.login==='api' || quota.login==='signedOut') return
    if (!quota.verified(quota.account) && recent(now,60)) return
    if (needsRefresh(now,quota.account,false)) refresh()
  }
  function needsRefresh(now,account,foreground,model) {
    if(resetDue(now))return true
    // A failed cold poll must not outlast the client's entire retry window.
    if(foreground && now-last>=2 && !quota.canRoute(account,model))return true
    if(recent(now,10))return false
    if(!quota.verified(account) || now-quota.verifiedAt>=240)return true
    // Each poll starts an app-server. Only active automatic routing needs
    // extra polls near the reserve. Manual refresh and resets bypass this.
    if(!foreground && now-lastAuto>=60 && now-last<120)return false
    if(!quota.updated)return true
    if(quota.decision(account,model))return now-last>=60
    const age=quota.near()?(foreground?12:20):(foreground?90:120)
    const oldest=Math.min(quota.updated,...quota.windows.filter(w=>quota.cutoff(w)).map(w=>w.seen))
    return now-Math.max(last,oldest)>=age || now-oldest>=FRESH-5
  }
  function resetDue(now) {
    return [quota.until,...quota.windows.map(w=>w.reset)].some(t=>t>last && t<=now)
  }
  async function prepare(account,model) {
    const now=quota.now()
    lastUse=lastAuto=now
    if(!inFlight && !needsRefresh(now,account,true,model))return
    const pending=inFlight || refresh()
    // An already protected or healthy turn need not wait for a routine poll.
    if(quota.canRoute(account,model) && (!quota.near() || quota.decision(account,model)))return
    let timer
    try {
      await Promise.race([pending,new Promise(resolve=>{timer=setTimeout(resolve,waitMs)})])
    } finally {clearTimeout(timer)}
  }
  const timer = setInterval(tick, 10000)
  timer.unref()
  return {
    refresh,prepare,request,
    get check() {return check},
    async verify(account) {
      if(closed || !account)return false
      if(!quota.verified(account)) {
        if(!inFlight)refresh()
        await identity.promise
      }
      return !closed && quota.verified(account)
    },
    active() { lastUse=quota.now();lastAuto=-Infinity;tick() },
    close() {closed=true;identity?.resolve();clearInterval(timer)}
  }
}
