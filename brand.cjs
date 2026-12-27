'use strict'
const fs=require('node:fs'),path=require('node:path')
const {NtExecutable,NtExecutableResource,Data,Resource}=require('resedit')
const {version}=require('./package.json')

async function writeIcon(file){
  const {imagesToIco}=await import('png-to-ico')
  const {PNG}=require('pngjs')
  const src=PNG.sync.read(fs.readFileSync(path.join(__dirname,'desktop','icon.png')))
  if(src.width!==256||src.height!==256)throw Error('Expected a 256px square SG icon')
  // Average source pixels at small shell sizes to retain thin strokes at fractional display scales.
  const images=[16,20,24,32,40,48,64,96,128].map(size=>{
    const dst=new PNG({width:size,height:size})
    const edge=i=>Math.round(i*src.width/size)
    for(let y=0;y<size;y++)for(let x=0;x<size;x++){
      let r=0,g=0,b=0,a=0,n=0
      for(let j=edge(y);j<edge(y+1);j++)for(let i=edge(x);i<edge(x+1);i++){
        const k=4*(j*src.width+i),alpha=src.data[k+3]
        r+=src.data[k]*alpha;g+=src.data[k+1]*alpha;b+=src.data[k+2]*alpha;a+=alpha;n++
      }
      if(a)dst.data.set([Math.round(r/a),Math.round(g/a),Math.round(b/a),Math.round(a/n)],4*(y*size+x))
    }
    return dst
  })
  const ico=imagesToIco([...images,src])
  fs.writeFileSync(file,ico)
  return ico
}

// Windows reads the executable resources even when the BrowserWindow has its own icon.
async function brand(stage){
  const ico=await writeIcon(path.join(stage,'SG Harness.ico'))
  const file=path.join(stage,'SG Harness.exe')
  const exe=NtExecutable.from(fs.readFileSync(file))
  const res=NtExecutableResource.from(exe)
  const icons=Data.IconFile.from(ico).icons.map(i=>i.data)
  Resource.IconGroupEntry.replaceIconsForResource(res.entries,1,1033,icons)
  const info=Resource.VersionInfo.fromEntries(res.entries)[0]
  info.setFileVersion(version+'.0')
  info.setProductVersion(version+'.0')
  info.setStringValues({codepage:1200,lang:1033},{
    CompanyName:'SG Harness',FileDescription:'SG Harness',InternalName:'SG Harness',
    ProductName:'SG Harness',OriginalFilename:'SG Harness.exe'
  })
  info.outputToResourceEntries(res.entries)
  res.outputResource(exe)
  fs.writeFileSync(file,Buffer.from(exe.generate()))
}
module.exports={brand,writeIcon}
