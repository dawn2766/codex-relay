// Remember only explicit, route-specific rejections. A reset, timeout or
// content error must never move Codex's own retry to another provider.
export class Availability {
  constructor(now) {
    this.now=now
    this.sites=new Map()
  }
  sync(providers) {
    for(const [id,old] of this.sites) {
      const site=providers.find(p=>p.id===id && p.key && p.key===old.key && p.baseUrl===old.baseUrl)
      if(!site)this.sites.delete(id)
      else if(old.compactEndpoint!==undefined && old.compactEndpoint!==!!site.compactEndpoint) {
        // The new compaction route hasn't failed. Keep ordinary inference cooldowns.
        for(const tag of old.until.keys())if(tag.startsWith('/responses/compact\n'))old.until.delete(tag)
        old.compactEndpoint=undefined
      }
    }
  }
  mark(site,model,path,seconds) {
    let entry=this.sites.get(site.id)
    if(!entry || entry.key!==site.key || entry.baseUrl!==site.baseUrl) {
      entry={key:site.key,baseUrl:site.baseUrl,until:new Map()}
      this.sites.set(site.id,entry)
    }
    if(path==='/responses/compact')entry.compactEndpoint=!!site.compactEndpoint
    const tag=path+'\n'+model
    if(entry.until.size>=64 && !entry.until.has(tag))entry.until.delete(entry.until.keys().next().value)
    entry.until.set(tag,this.now()+seconds)
  }
  paused(model,path) {
    const result=[]
    for(const [id,site] of this.sites) {
      const until=site.until.get(path+'\n'+model)
      if(until>this.now())result.push({id,until})
    }
    return result
  }
}
