import {createInterface} from 'node:readline'
import {createRelay} from './relay.mjs'
import {Quota,monitor} from './quota.mjs'
import {bind} from './discover.mjs'
import {transport} from './transport.mjs'

// Control plane is the parent process's anonymous pipe, never an HTTP endpoint.
const input = createInterface({input:process.stdin,crlfDelay:Infinity})
const quota = new Quota()
let config, server, watcher, send, proxy, executable, last = null, connected = 0
function publish() {
  const state = {ready:!!server?.listening, pid:process.pid,mode:config?.mode,quota:quota.status(),last,connected,
    usable:config?.providers.filter(s=>s.key).map(s=>s.id)}
  process.stdout.write(JSON.stringify(state)+'\n')
}
function report(site,kind,code) {
  last = {site,kind,code,at:Math.floor(Date.now()/1000)}
  publish()
}
function configure(msg) {
  const providers = bind(msg.providers)
  const mode = msg.mode
  if (!['auto','official'].includes(mode) && !providers.some(p=>p.id===mode))
    throw new Error('invalid_mode')
  config = {mode,providers}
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
    active:(account,prepare)=>{
      connected = Math.floor(Date.now()/1000)
      return prepare ? watcher.prepare(account) : watcher.active()
    },
    authorize:async account=>{
      if (quota.verifiedAccount !== account || quota.now()-quota.updated>=300) await watcher.refresh()
      return !!account && quota.verifiedAccount === account && quota.now()-quota.updated<300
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
