// Remember only explicit, route-specific rejections. A reset, timeout or
// content error must never move Codex's own retry to another provider.
export class Availability {
  constructor(now) {
    this.now=now
    this.sites=new Map()
  }
  sync(providers) {
    for(const [id,old] of this.sites)
      if(!providers.some(p=>p.id===id && p.key && p.key===old.key && p.baseUrl===old.baseUrl))
        this.sites.delete(id)
  }
  mark(site,model,path,seconds) {
    let entry=this.sites.get(site.id)
    if(!entry || entry.key!==site.key || entry.baseUrl!==site.baseUrl) {
      entry={key:site.key,baseUrl:site.baseUrl,until:new Map()}
      this.sites.set(site.id,entry)
    }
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
