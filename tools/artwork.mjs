import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {Resvg} from '@resvg/resvg-js'
mkdirSync('build',{recursive:true})
const svg=readFileSync('assets/relay.svg','utf8')
const render=(data,size)=>new Resvg(data,{fitTo:{mode:'width',value:size}}).render().asPng()
const sizes=[16,20,24,32,40,48,64,128,256]
const header=Buffer.alloc(6+16*sizes.length)
header.writeUInt16LE(1,2)
header.writeUInt16LE(sizes.length,4)
let pos=header.length
const images=sizes.map((size,i)=>{
  const image=render(svg,size)
  const entry=6+i*16
  header[entry]=header[entry+1]=size%256
  header.writeUInt16LE(1,entry+4)
  header.writeUInt16LE(32,entry+6)
  header.writeUInt32LE(image.length,entry+8)
  header.writeUInt32LE(pos,entry+12)
  pos+=image.length
  return image
})
writeFileSync('build/Relay.ico',Buffer.concat([header,...images]))
writeFileSync('assets/relay.png',images.at(-1))
writeFileSync('build/icon-small.png',images[3])
