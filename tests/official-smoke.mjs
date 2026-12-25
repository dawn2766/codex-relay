// Opt-in smoke test. Consumes one small official turn. No third parties.
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {tmpdir} from 'node:os'
import {createRelay} from '../src/relay.mjs'
import {transport} from '../src/transport.mjs'
import {Quota,readLimits} from '../src/quota.mjs'

const executable = process.env.CODEX_APP_RUNTIME_CLI_PATH || 'codex'
const proxy = process.env.RELAY_TEST_PROXY || ''
const upstream = transport(proxy)
const quota = new Quota()
quota.update(await readLimits(executable))
console.log('Quota windows',quota.windows.map(w=>w.mins))
if (quota.blocked(quota.account)) throw new Error('Official subscription is exhausted')
const prefix = '/'+randomBytes(16).toString('hex')+'/codex'
const relay = createRelay({prefix,quota,settings:()=>({mode:'official',providers:[]}),
  send:async req => {
    const res=await upstream(req)
    console.log('Official',new URL(req.url).pathname,res.status,
      'account match',quota.account===req.headers['chatgpt-account-id'],req.headers.originator)
    return res
  }, report:(...event)=>console.log(...event)})
relay.listen(0,'127.0.0.1')
await once(relay,'listening')
const url='http://127.0.0.1:'+relay.address().port+prefix
const child=spawn(executable,['exec','--ignore-user-config','--ephemeral','--skip-git-repo-check',
  '--json','--sandbox','read-only','-C',tmpdir(),'-c','cli_auth_credentials_store="keyring"',
  '-c','openai_base_url="'+url+'"','-m','gpt-6.3-astra','--effort','low',
  'Reply exactly OK. No tools.'],{timeout:90000,windowsHide:true})
child.stdin.end()
let ok=false
child.stdout.on('data',d=>{if (d.toString().includes('"text":"OK"')) ok=true})
child.stderr.resume()
const [code]=await once(child,'exit')
console.log('Official turn',code,'answer matched',ok)
if (code || !ok) process.exitCode=1
relay.close()
relay.closeAllConnections()
upstream.close()
