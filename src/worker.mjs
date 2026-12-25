import {createInterface} from 'node:readline'
import {createRelay} from './relay.mjs'
import {Quota,monitor} from './quota.mjs'
import {bind,loadUser} from './discover.mjs'
import {transport} from './transport.mjs'
import {Availability,Usage} from './availability.mjs'

// Control plane is the parent process's anonymous pipe, never an HTTP endpoint.
const input = createInterface({input:process.stdin,crlfDelay:Infinity})
const quota = new Quota()
const availability=new Availability(quota.now)
const totals=new Usage()
const incidents=[]
let recentModel, recentPath
let config, server, watcher, send, proxy, executable, last = null, connected = 0
function publish() {
  const state = {ready:!!server?.listening, pid:process.pid,mode:config?.mode,quota:quota.status(recentModel),last,connected,
    login:quota.login,external:config?.external,paused:availability.paused(recentModel,recentPath),totals:[...totals.values()],incidents,
    usable:config?.providers.filter(s=>s.key).map(s=>s.id)}
  process.stdout.write(JSON.stringify(state)+'\n')
}
function usage(site,info) {
  if(!config.providers.some(p=>p.id===site.id && p.baseUrl===site.baseUrl))return
  if(totals.add(site.id,info))publish()
}
function report(site,kind,code,detail) {
  if(kind==='http' && config.providers.some(p=>p.id===site))totals.accepted(site)
  last = {site,kind,code,at:Math.floor(Date.now()/1000),...detail}
  if(detail) {
    incidents.unshift(last)
    incidents.length=Math.min(incidents.length,6)
  }
  publish()
}
function configure(msg) {
  let user,external=true
  try {
    user=loadUser()
    external=(user.model_provider??'openai')!=='openai' ||
      !!user.openai_base_url && user.openai_base_url!=='http://127.0.0.1:'+msg.port+msg.prefix
  }catch{}
  const providers = bind(msg.providers,()=>user??{})
  const mode = external?'official':msg.mode
  if (!['auto','official'].includes(mode) && !providers.some(p=>p.id===mode))
    throw new Error('invalid_mode')
  for(const old of config?.providers??[]) {
    if(!providers.some(p=>p.id===old.id && p.baseUrl===old.baseUrl))totals.delete(old.id)
  }
  availability.sync(providers)
  config = {mode,providers,external,get login(){return quota.login},strictReserve:msg.strictReserve===true}
  quota.configure({fiveHour:msg.fiveHourReserve,week:msg.weekReserve})
  if (!send || proxy !== msg.proxy) {
    proxy = msg.proxy
    send = transport(proxy)
  }
  if (executable!==msg.executable) {
    watcher?.close()
    executable=msg.executable
    watcher = monitor(quota,executable,publish)
  }
  if (server) return publish()
  const prefix = msg.prefix
  server = createRelay({prefix,bridgePort:msg.pipe?msg.port:undefined,quota,settings:()=>config,send:req=>send(req),report,
    changed:publish,availability,usage,
    active:(account,prepare,model,path)=>{
      recentModel=model
      recentPath=path
      connected = Math.floor(Date.now()/1000)
      return prepare ? watcher.prepare(account) : watcher.active()
    },
    authorize:async account=>{
      if (!quota.verified(account)) await watcher.refresh()
      return quota.verified(account)
    }})
  server.on('error', () => process.exit(2))
  if (msg.pipe && !/^codex-relay-[0-9a-f]{32}$/.test(msg.pipe)) throw new Error('invalid_pipe')
  server.listen(msg.pipe?{path:'\\\\.\\pipe\\'+msg.pipe}:{port:msg.port,host:'127.0.0.1',exclusive:true},()=>{
    publish()
    watcher.refresh()
  })
}
input.on('line',line=>{
  try {
    const msg = JSON.parse(line)
    switch(msg.command) {
      case 'configure': configure(msg); break
      case 'refresh': watcher?.refresh(); break
      case 'ping': publish(); break
      default: throw new Error('invalid_command')
    }
  } catch {process.exit(3)}
})
// No exception text, CLI data or upstream bodies in log files or stdout.
input.on('close',()=>process.exit(0))
process.on('uncaughtException',()=>process.exit(4))
process.on('unhandledRejection',()=>process.exit(5))
