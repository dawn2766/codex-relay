import { createRequire } from 'node:module'
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseProviders } from './protocol.mjs'

const require = createRequire(import.meta.url)
const {parse} = require(existsSync(new URL('./toml.cjs',import.meta.url)) ? './toml.cjs' : 'smol-toml')
const home = process.env.CODEX_HOME || join(homedir(),'.codex')

export function loadUser() {
  const path = join(home,'config.toml')
  if (!existsSync(path)) return {}
  return parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''))
}

function credential(entry) {
  const env = entry.env_key
  const bearer = entry.experimental_bearer_token
  if (env && bearer) return null
  if (env && typeof env==='string' && /^[A-Z_][A-Z0-9_]{0,100}(?:KEY|TOKEN)$/i.test(env)
    && !/^(?:OPENAI|CHATGPT|CODEX|AWS|GITHUB|AZURE)_/i.test(env)) return {envKey:env}
  if (typeof bearer==='string' && /^[\x21-\x7e]+$/.test(bearer) && !bearer.startsWith('eyJ'))
    return {inline:true}
  return null
}

// Import metadata only from the trusted user layer. Never scan projects,
// auth.json, keychains, headers, or results of credential commands.
export function discover(config) {
  const result=[]
  let omitted=0
  for(const [id,entry] of Object.entries(config.model_providers??{})) {
    try {
      if(!entry || entry.requires_openai_auth || entry.auth || entry.query_params ||
        entry.http_headers || entry.env_http_headers || (entry.wire_api??'responses')!=='responses' ||
        ['auto','official','openai','local','chatgpt'].includes(id.toLowerCase()) ||
        typeof entry.base_url!=='string') throw Error()
      const c=credential(entry)
      const [p]=parseProviders([{id,baseUrl:entry.base_url}])
      if (!c || /\/responses$/i.test(p.baseUrl) || p.baseUrl!==(entry.base_url.replace(/\/+$/,''))) throw Error()
      result.push({id,baseUrl:p.baseUrl,envKey:c.envKey??'',inline:!!c.inline,imported:true})
    } catch {omitted++}
  }
  return {sites:result,omitted,official:(config.model_provider??'openai')==='openai',
    custom:config.openai_base_url!=null}
}

// Only an approved id + origin + path + credential source can be used.
// Changing endpoints in config.toml never transfers an old credential.
export function bind(entries,read=loadUser) {
  let config={}, available=[]
  if (entries.some(s=>s.imported)) {
    try { config=read(); available=discover(config).sites } catch {}
  }
  return parseProviders(entries.map(s=>{
    if(s.disabled)return {...s,key:''}
    if(!s.imported)return s
    const match=available.find(p=>p.id===s.id && p.baseUrl===s.baseUrl && p.envKey===s.envKey && p.inline===!!s.inline)
    const key=!match?'':match.inline?config.model_providers[s.id].experimental_bearer_token:s.key
    return {...s,key}
  }))
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(JSON.stringify(discover(loadUser()))) }
  catch { process.exitCode=1 } // Parser errors can contain credential-bearing lines.
}
