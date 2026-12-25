import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

// Use the logged-in app server's public RPC. Never open auth.json, the keyring,
// or a session database. A short-lived client also picks up account changes.
export function readLimits(executable) {
  return new Promise((resolve, reject) => {
    const proc = spawn(executable, ['app-server', '--stdio'], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, RUST_LOG: 'off' }
    })
    const input = createInterface({input:proc.stdout})
    const timer = setTimeout(() => finish(), 18000)
    let closed = false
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
      if (result?.accountId && result?.rateLimits) resolve(result)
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
        send('account/rateLimits/read', 2, {})
      } else if (msg.id === 2 || msg.error) finish(msg.result)
    })
    send('initialize', 1, {clientInfo:{name:'codex_relay',title:'CodexRelay',version:'1.0.0'}})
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

export class Quota {
  constructor(now = epoch) {
    this.now = now
    this.account = ''
    this.verifiedAccount = ''
    this.windows = []
    this.updated = 0
    this.until = 0
    this.deniedAt = 0
    this.version = 0
    // Standalone callers opt in. The desktop supplies its persisted settings.
    this.configure({fiveHour:0,week:0})
  }
  configure(reserve=DEFAULT_RESERVE) {
    this.reserve={300:percent(reserve.fiveHour),10080:percent(reserve.week)}
  }
  cutoff(w) { return this.reserve[w.mins] ?? 0 }
  live(w) { return !w.reset || w.reset>this.now() }
  near() {
    return this.windows.some(w=>this.live(w) && this.cutoff(w)>0 &&
      100-w.used <= this.cutoff(w)+(w.mins===300?10:3))
  }
  decision(account) {
    if(!account || account!==this.account) return null
    if(this.blocked(account)) return {reason:'exhausted',until:this.until}
    // Do not carry a paid route over a reset or an old account reading.
    if(!this.updated || this.now()-this.updated>=180 || this.updated>this.now())return null
    const low=this.windows.filter(w=>this.live(w) && this.cutoff(w)>0 && 100-w.used<=this.cutoff(w))
    if(!low.length)return null
    return {reason:'reserve',until:Math.max(...low.map(w=>w.reset || this.updated+180)),
      triggered:low.map(w=>w.mins)}
  }
  update(result, atVersion = this.version) {
    // Ignore polls started before a more recent explicit refusal.
    if (atVersion !== this.version) return
    const r = result.rateLimitsByLimitId?.codex ?? result.rateLimits
    if (!result.accountId || !r || (r.limitId && r.limitId !== 'codex')) return
    this.verifiedAccount = result.accountId
    const now = this.now()
    if (this.account !== result.accountId) {
      this.deniedAt = 0
      this.until = 0
    }
    this.account = result.accountId
    this.windows = [windowInfo(r.primary),windowInfo(r.secondary)].filter(Boolean)
    this.updated = now
    const exhausted = this.windows.filter(w=>w.used>=100 && this.live(w))
    // Respect the backend's permission bit even if the UI rounded 99.x to 100.
    if (result.ordinaryUsageAllowed === true) {
      this.until = 0
      this.deniedAt = 0
    } else if (exhausted.length && (result.ordinaryUsageAllowed === false
        || r.rateLimitReachedType === 'rate_limit_reached')) {
      this.until = Math.max(...exhausted.map(w => w.reset || now+60))
    } else if (!this.deniedAt) this.until = 0
  }
  denied(account, until) {
    this.version++
    if (account !== this.account) {
      this.account = account
      this.updated = 0
      this.windows = []
    }
    this.deniedAt = this.now()
    this.until = until
  }
  blocked(account) {
    return !!account && account === this.account && this.until > this.now()
      && Math.max(this.deniedAt, this.updated) > this.now() - 300
  }
  status() {
    return {windows:this.windows, updated:this.updated,until:0,...this.decision(this.account)}
  }
}

export function monitor(quota, executable, notify, read=readLimits) {
  let inFlight, last = 0, lastUse = 0, closed=false
  async function refresh() {
    if(closed)return
    if (inFlight) return inFlight
    last = quota.now()
    const version = quota.version
    inFlight = read(executable)
      .then(result => {if(!closed)quota.update(result,version)})
      .catch(() => {}) // No fresh evidence -> ask official inference first.
      .finally(() => { inFlight = null; if(!closed)notify() })
    return inFlight
  }
  function tick() {
    const now = quota.now()
    // Do not keep starting app servers all week while the PC is idle.
    // An expired snapshot will go to official inference first on return.
    if (now-lastUse >= 600) return
    const due = quota.decision(quota.account) ? 60 : quota.near() ? 20 : 120
    if (resetDue(now) || now-last>=due) refresh()
  }
  function resetDue(now) {
    return [quota.until,...quota.windows.map(w=>w.reset)].some(t=>t>last && t<=now)
  }
  async function prepare(account) {
    const now=quota.now()
    lastUse=now
    const due=quota.decision(account)?60:quota.near()?12:90
    if(inFlight) return inFlight
    if(now-last<10 && !resetDue(now))return
    if(account!==quota.account || !quota.updated || resetDue(now) ||
        now-last>=due || now-quota.updated>=175) await refresh()
  }
  const timer = setInterval(tick, 10000)
  timer.unref()
  return {
    refresh,prepare,
    active() { lastUse = quota.now(); tick() },
    close() {closed=true;clearInterval(timer)}
  }
}
