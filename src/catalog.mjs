import {hash} from 'node:crypto'

// Slugs are stable across reordering and key rotation. A different endpoint
// must never inherit a saved thread, even if it reuses the same site ID.
const digest=values=>hash('sha256',JSON.stringify(values)).slice(0,24)

export class ModelCatalog {
  routes=new Map()
  revision=''
  etag=''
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
      }
    }
    const revision=this.routes.size?digest([...this.routes.keys()]):''
    if(revision!==this.revision) {
      this.revision=revision
      this.etag=this.tag()??'"relay-empty"'
    }
  }

  // Codex compares the model list ETag with x-models-etag on a turn.
  // A fetch by one app-server doesn't mean the others have updated. Echo
  // the merged tag on site turns too. Matching tags cost no extra request.
  tag(upstream) {
    return this.revision?'"relay-'+digest([upstream,this.revision])+'"':upstream
  }

  hint(headers,official) {
    const name='x-models-etag'
    if(official && headers[name])headers[name]=this.tag(headers[name])
    else if(this.etag)headers[name]=this.etag
  }

  requestHeaders(headers) {
    if(this.etag) {
      delete headers['if-none-match']
      delete headers['if-modified-since']
    }
  }

  merge(remote,data,token) {
    if(!this.revision){this.etag='';return}
    const list=data?.models
    // Never turn a paid choice into the default on an empty/error response.
    if(!Array.isArray(list) || !list.some(m=>m?.slug && m.visibility==='list'))return
    const count=list.length
    const original=new Map(list.map(m=>[m?.slug,m]))
    let priority=list.reduce((n,m)=>Number.isInteger(m?.priority)?Math.max(n,m.priority):n,0)
    for(const [slug,{site,model}] of this.routes) {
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
      list.push({...info,slug,display_name:(site?.id??'官方')+' · '+model,
        description:site?'仅通过 '+site.id+' 调用 '+model+'，按站点计费。':
          '仅使用 ChatGPT 订阅，额度不足时也不切换到备用站点。',
        priority:++priority,visibility:'list',supported_in_api:true,upgrade:null,availability_nux:null})
    }
    if(list.length===count)return
    const h=remote.headers
    for(const key of ['content-encoding','content-length','content-md5','last-modified','digest'])delete h[key]
    h['content-type']='application/json'
    h['cache-control']='private, no-store'
    h.etag=this.tag(h.etag)
    remote.bytes=Buffer.from(JSON.stringify(data))
    this.etag=h.etag
  }
}
