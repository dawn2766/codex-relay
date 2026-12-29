import {createInterface} from 'node:readline'
import {createRelay} from './relay.mjs'
import {Quota,monitor} from './quota.mjs'
import {bind,discover,loadUser,matches,revision} from './discover.mjs'
import {transport} from './transport.mjs'
import {connectWebSocket} from './responses-ws.mjs'
import {Availability} from './availability.mjs'
import {modelIds} from './protocol.mjs'

// Control plane is the parent process's anonymous pipe, never an HTTP endpoint.
const input = createInterface({input:process.stdin,crlfDelay:Infinity})
const quota = new Quota()
const availability=new Availability(quota.now)
let recentModel, recentPath
let config, server, watcher, send, proxy, executable, last = null, stamp, current, recheck, draining=false
function publish() {
  const state = {ready:server.listening, pid:process.pid,revision:current?.revision,mode:config.mode,quota:quota.status(recentModel),last,
    quotaCheck:watcher?.check,login:quota.login,external:config.external && !current?.waitingForInstall,unavailable:config.unavailable,
    nativeProvider:config.nativeProvider,imports:config.imports,paused:availability.paused(recentModel,recentPath),
    usable:config.usable,unlinked:config.unlinked}
  process.stdout.write(JSON.stringify(state)+'\n')
}
function report(site,kind,code) {
  last = {site,kind,code,at:Math.floor(Date.now()/1000)}
  publish()
}
function configure(msg,confirm=false) {
  if(draining)return
  clearTimeout(recheck)
  const previous=stamp
  stamp=revision()
  current=msg
  let user
  try {user=loadUser()} catch {}
  const catalog=discover(user??{})
  const mismatch=!catalog.official || user?.openai_base_url!=='http://127.0.0.1:'+msg.port+msg.prefix
  // Editors can truncate, replace or briefly lock config.toml. Block new
  // dispatch immediately. Only retire after a stable, readable change.
  const retry=!msg.waitingForInstall && mismatch && (!confirm || previous!==stamp)
  if(retry)recheck=setTimeout(()=>configure(msg,true),400)
  const unavailable=!msg.waitingForInstall && (retry || !stamp || !user)
  const external=!!msg.waitingForInstall || (!unavailable && mismatch)
  const providers=external || unavailable?[]:bind(msg.providers,user,catalog.sites)
  const imports=catalog.sites.filter(p=>!msg.providers.some(s=>s.imported && matches(p,s))).length
  const unlinked=msg.providers.filter(s=>s.imported && !catalog.sites.some(p=>matches(p,s))).map(s=>s.id)
  // A model-only listener never inherits a paid default or auto-failover.
  const mode = external?null:msg.modelsOnly?'official':msg.mode
  const switching=!!config && config.modelsOnly!==!!msg.modelsOnly
  if (!external && !unavailable && !['auto','official'].includes(mode) && !providers.some(p=>p.id===mode))
    throw new Error('invalid_mode')
  if(!unavailable)availability.sync(providers)
  const usable=providers.filter(p=>p.key).map(p=>p.id)
  config = {mode,providers,modelsOnly:!!msg.modelsOnly,officialModels:modelIds(msg.officialModels),usable,imports,unlinked,external,unavailable,nativeProvider:!catalog.official,
    get login(){return quota.login},strictReserve:msg.strictReserve===true,codexIm:msg.codexIm===true}
  quota.configure({fiveHour:msg.fiveHourReserve,week:msg.weekReserve})
  if (!send || proxy !== msg.proxy) {
    proxy = msg.proxy
    send = transport(proxy)
  }
  if(external || unavailable) {
    watcher?.close()
    watcher=null
    if(external)server?.closeTunnels()
  } else if (!watcher || switching || executable!==msg.executable) {
    watcher?.close()
    executable=msg.executable
    watcher = monitor(quota,executable,publish)
    if(server && !msg.modelsOnly)watcher.refresh()
  }
  if (server) return publish()
  const prefix = msg.prefix
  server = createRelay({prefix,bridgePort:msg.pipe?msg.port:undefined,quota,settings:()=>{
    if(!draining && revision()!==stamp)configure(current)
    return config
  },send:req=>send(req),connect:req=>connectWebSocket(req,send.agent),report,
    changed:publish,availability,
    active:(account,prepare,model,path)=>{
      recentModel=model
      recentPath=path
      if(!current?.modelsOnly)return prepare ? watcher?.prepare(account,model) : watcher?.active()
    },
    authorize:account=>watcher?.verify(account)})
  server.on('error', () => process.exit(2))
  if (msg.pipe && !/^codex-relay-[0-9a-f]{32}$/.test(msg.pipe)) throw new Error('invalid_pipe')
  server.listen(msg.pipe?{path:'\\\\.\\pipe\\'+msg.pipe}:{port:msg.port,host:'127.0.0.1',exclusive:true},()=>{
    publish()
    if(!current?.modelsOnly)watcher?.refresh()
  })
}
input.on('line',line=>{
  try {
    const msg = JSON.parse(line)
    switch(msg.command) {
      case 'configure': configure(msg); break
      case 'drain':
        draining=true
        clearTimeout(recheck)
        current=null
        watcher?.close()
        watcher=null
        config={external:true,providers:[],usable:[]}
        availability.sync([])
        server.closeTunnels(true)
        server.close()
        break
      case 'refresh': watcher?.request(msg.manual); break
      case 'closeIdle': server?.closeIdleModels(); break
      case 'ping': publish(); break
      default: throw new Error('invalid_command')
    }
  } catch {process.exit(3)}
})
// No exception text, CLI data or upstream bodies in log files or stdout.
input.on('close',()=>process.exit(0))
process.on('uncaughtException',()=>process.exit(4))
process.on('unhandledRejection',()=>process.exit(5))
