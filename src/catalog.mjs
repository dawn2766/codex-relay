import {hash} from 'node:crypto'
import {clearEncoding} from './protocol.mjs'

// Slugs are stable across reordering and key rotation. A different endpoint
// must never inherit a saved thread, even if it reuses the same site ID.
const digest=values=>hash('sha256',JSON.stringify(values)).slice(0,24)
const clientKey=(headers,origin=headers.originator)=>headers['chatgpt-account-id']+'\0'+origin
const MAX_CLIENTS=16
// Briefly notify other instances of the same client. Echoing a matching tag
// indefinitely would renew Codex's cache without checking the upstream list.
const ECHO_MS=60_000

export class ModelCatalog {
  routes=new Map()
  revision=''
  fallback=''
  tags=new Map()
  // Remember removed models until the worker retires. Open conversations
  // can keep using a stale slug even after the picker has refreshed.
  hadModels=false

  sync({providers,officialModels}) {
    if(this.providers===providers && this.officialModels===officialModels)return
    this.providers=providers
    this.officialModels=officialModels
    // Uploads in progress keep their original map through credential changes.
    this.routes=new Map()
    for(const model of officialModels??[]) {
      this.routes.set('relay-'+digest(['official',model]),{model})
      this.hadModels=true
    }
    for(const site of providers) {
      if(site.models?.length)this.hadModels=true
      if(!site.key || site.disabled)continue
      for(const model of site.models??[]) {
        const slug='relay-'+digest([site.id,site.baseUrl,model])
        this.routes.set(slug,{site,model})
        // Keep old "only this site" threads usable without offering a
        // second picker entry or widening their routing permission.
        if(site.compactTarget)
          this.routes.set('relay-'+digest([site.id,site.baseUrl,model,'direct']),{site,model,direct:true})
      }
    }
    const revision=this.routes.size?digest([...this.routes].map(([slug,r])=>[slug,r.site?.compactTarget])):''
    if(revision!==this.revision) {
      this.revision=revision
      this.tags.clear()
      this.fallback=this.tag()??'"relay-empty"'
    }
  }

  // Codex compares the list ETag with x-models-etag on a turn. Upstream
  // catalogs can vary by account and origin even when Relay's list is stable.
  tag(upstream) {
    return this.revision?'"relay-'+digest([upstream,this.revision])+'"':upstream
  }

  hint(headers,official,source) {
    const name='x-models-etag'
    if(official && headers[name]) {
      headers[name]=this.tag(headers[name])
      return
    }
    // A site's catalog is independent of the native picker. Even without
    // aliases, forwarding its tag makes Codex refetch /models on every turn.
    if(!official)delete headers[name]
    if(!this.fallback)return
    // Desktop can prefetch as codex_cli_rs before initialize. A prefetch
    // cannot acknowledge removal on behalf of a different client.
    const entry=this.tags.get(clientKey(source)) ??
      (this.revision?this.tags.get(clientKey(source,'codex_cli_rs')):undefined)
    if(!entry)headers[name]=this.fallback
    else if(entry.tag && Date.now()<entry.until)headers[name]=entry.tag
  }

  needsList(headers) {
    return !!this.revision || (!!this.fallback && !this.tags.has(clientKey(headers)))
  }

  remember(source,tag) {
    const key=clientKey(source)
    this.tags.delete(key)
    if(this.tags.size>=MAX_CLIENTS)this.tags.delete(this.tags.keys().next().value)
    this.tags.set(key,{tag,until:Date.now()+ECHO_MS})
  }

  merge(remote,data,source) {
    const list=data?.models
    // Never turn a paid choice into the default on an empty/error response.
    if(!Array.isArray(list) || !list.some(m=>m?.slug && m.visibility==='list'))return
    // Preserve the native ETag on removal. Other instances can still have
    // the merged list even if they send the same account and originator.
    if(!this.revision)return this.remember(source,remote.headers.etag)
    const token=source.authorization.slice(7)
    const count=list.length
    const original=new Map(list.map(m=>[m?.slug,m]))
    let priority=list.reduce((n,m)=>Number.isInteger(m?.priority)?Math.max(n,m.priority):n,0)
    for(const [slug,{site,model,direct}] of this.routes) {
      if(original.has(slug) || site?.key===token)continue
      const match=original.get(model)
      // Keep Codex's tool and reasoning settings for known models. A remote
      // /models ID alone does not promise reasoning tiers or a context size.
      const info=match?.visibility==='list'?match:{
        shell_type:'unified_exec',base_instructions:'',input_modalities:['text'],
        supported_reasoning_levels:[],default_reasoning_level:null,default_reasoning_summary:'none',
        supports_reasoning_summaries:false,support_verbosity:false,supports_parallel_tool_calls:true,
        truncation_policy:{mode:'tokens',limit:10000},experimental_supported_tools:[]
      }
      const target=!direct && site?.compactTarget
      const suffix=direct?'（仅本站）':target==='auto'?'（压缩后自动）':target==='compact'?'（委托压缩）':''
      list.push({...info,slug,display_name:(site?.id??'官方')+' · '+model+suffix,
        description:target==='auto'?'先用 '+site.id+'。压缩和带摘要的后续请求由其他渠道处理，消耗订阅额度或按站点计费。':
          target==='compact'?'仅压缩时将完整历史发给其他渠道，可能额外计费。压缩后回到 '+site.id+' 续聊。':
          site?'仅通过 '+site.id+' 调用 '+model+'，按站点计费。':
          '仅使用 ChatGPT 订阅，额度不足时也不切换到备用站点。',
        priority:++priority,visibility:direct?'hide':'list',supported_in_api:true,upgrade:null,availability_nux:null})
    }
    if(list.length===count)return
    const h=remote.headers
    clearEncoding(h)
    delete h['last-modified']
    h['content-type']='application/json'
    h['cache-control']='private, no-store'
    h.etag=this.tag(h.etag)
    remote.bytes=Buffer.from(JSON.stringify(data))
    this.remember(source,h.etag)
  }
}
