import {createInterface} from 'node:readline'
import {createRelay} from './relay.mjs'
import {Quota,monitor} from './quota.mjs'
import {bind,discover,loadUser,matches} from './discover.mjs'
import {transport} from './transport.mjs'
import {Availability} from './availability.mjs'

// Control plane is the parent process's anonymous pipe, never an HTTP endpoint.
const input = createInterface({input:process.stdin,crlfDelay:Infinity})
const quota = new Quota()
const availability=new Availability(quota.now)
let recentModel, recentPath
let config, server, watcher, send, proxy, executable, last = null
function publish() {
  const state = {ready:server.listening, pid:process.pid,mode:config.mode,quota:quota.status(recentModel),last,
    login:quota.login,external:config.external,imports:config.imports,paused:availability.paused(recentModel,recentPath),
    usable:config.usable}
  process.stdout.write(JSON.stringify(state)+'\n')
}
function report(site,kind,code) {
  last = {site,kind,code,at:Math.floor(Date.now()/1000)}
  publish()
}
function configure(msg) {
  let user
  try {user=loadUser()} catch {}
  const catalog=discover(user??{})
  const external=!user || !catalog.official || (catalog.custom &&
    user.openai_base_url!=='http://127.0.0.1:'+msg.port+msg.prefix)
  const providers=bind(msg.providers,user,catalog.sites)
  const imports=catalog.sites.filter(p=>!msg.providers.some(s=>s.imported && matches(p,s))).length
  const mode = external?'official':msg.mode
  if (!['auto','official'].includes(mode) && !providers.some(p=>p.id===mode))
    throw new Error('invalid_mode')
  availability.sync(providers)
  const usable=providers.filter(p=>p.key).map(p=>p.id)
  config = {mode,providers,usable,imports,external,get login(){return quota.login},strictReserve:msg.strictReserve===true}
  quota.configure({fiveHour:msg.fiveHourReserve,week:msg.weekReserve})
  if (!send || proxy !== msg.proxy) {
    proxy = msg.proxy
    send = transport(proxy)
  }
  if (!watcher || executable!==msg.executable) {
    watcher?.close()
    executable=msg.executable
    watcher = monitor(quota,executable,publish)
    if(server)watcher.refresh()
  }
  if (server) return publish()
  const prefix = msg.prefix
  server = createRelay({prefix,bridgePort:msg.pipe?msg.port:undefined,quota,settings:()=>config,send:req=>send(req),report,
    changed:publish,availability,
    active:(account,prepare,model,path)=>{
      recentModel=model
      recentPath=path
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
