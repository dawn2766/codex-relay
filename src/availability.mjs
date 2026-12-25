// Totals are volatile. Distinguish accepted responses from metered ones
// because a provider may omit usage or a stream may end prematurely.
export class Usage extends Map {
  accepted(id) {
    const row=this.get(id)??{id,input:0,output:0,count:0,requests:0}
    row.requests++
    this.set(id,row)
  }
  add(id,info) {
    const row=this.get(id)
    const input=info?.input_tokens??info?.prompt_tokens
    const output=info?.output_tokens??info?.completion_tokens
    if(!row || row.count>=row.requests ||
       ![input,output].every(n=>Number.isSafeInteger(n) && n>=0 && n<1e9))return false
    row.input+=input
    row.output+=output
    row.count++
    return true
  }
}

// All state belongs to one worker. Probe a recovering route with one real
// request only. Never make synthetic inferences or persist a key or model.
export class Availability {
  constructor(now) {
    this.now=now
    this.sites=new Map()
    this.sequence=0
  }
  sync(providers) {
    for(const [id,old] of this.sites) {
      if(!providers.some(p=>p.id===id && p.key && p.key===old.key && p.baseUrl===old.baseUrl))
        this.sites.delete(id)
    }
  }
  begin(site,model,path,manual=false) {
    let item=this.sites.get(site.id)
    if(!item || item.key!==site.key || item.baseUrl!==site.baseUrl) {
      item={key:site.key,baseUrl:site.baseUrl,tracks:new Map()}
      this.sites.set(site.id,item)
    }
    const tag=path+'\n'+model
    let track=item.tracks.get(tag)
    if(!track) {
      if(item.tracks.size>=64)item.tracks.delete(item.tracks.keys().next().value)
      track={fails:0,until:0,probe:0,last:0}
      item.tracks.set(tag,track)
    }
    if(!manual && (track.until>this.now() || track.probe))return null
    const ticket=++this.sequence
    if(track.until && !manual)track.probe=ticket
    return (kind,status=0,retryAfter='')=>{
      if(track.probe===ticket)track.probe=0
      if(kind==='cancel' || ticket<track.last)return
      track.last=ticket
      const now=this.now()
      if(kind==='ok' || kind==='input' || kind==='context') {
        track.fails=track.until=0
        return
      }
      track.fails++
      let delay=0
      if(kind==='uncertain')delay=30
      else if(kind==='unsupported')delay=300
      else if([401,402,403].includes(status))delay=120
      else if(status===429)delay=60
      else if(track.fails>=2)delay=30*2**Math.min(4,track.fails-2)
      if(retryAfter && [429,503].includes(status)) {
        const requested=/^\d+$/.test(retryAfter)?Number(retryAfter):Math.ceil(Date.parse(retryAfter)/1000)-now
        if(requested>0)delay=Math.min(900,requested)
      }
      if(delay)track.until=now+delay
    }
  }
  paused(model,path) {
    const result=[]
    for(const [id,site] of this.sites) {
      const track=site.tracks.get(path+'\n'+model)
      if(track?.until>this.now())result.push({id,until:track.until})
    }
    return result
  }
}
