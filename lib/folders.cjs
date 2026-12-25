'use strict'
const fs=require('node:fs/promises'),path=require('node:path')
const skip=/^(?:\.|node_modules$|windows$|program files(?: \(x86\))?$|programdata$|appdata$|system volume information$|\$|__pycache__$|venv$|dist$|site-packages$|vendor$|cache$|temp$|recovery$)/i
const norm=s=>s.normalize('NFC').toLowerCase()
const fixed=()=>{
  if(process.platform!=='win32')return []
  const koffi=require('koffi')
  const getType=koffi.load('kernel32.dll').func('uint32_t __stdcall GetDriveTypeW(str16)')
  return [...'CDEFGHIJKLMNOPQRSTUVWXYZAB'].map(x=>x+':\\').filter(d=>getType(d)===3)
}
async function directory(input,roots){
  if(typeof input!=='string'||!path.isAbsolute(input)||input.length>1000||/[\x00-\x1f*?"<>|]/.test(input))return null
  if(process.platform==='win32'&&(!/^[a-z]:[\\/]/i.test(input)||input.slice(2).includes(':')))return null
  const clean=path.resolve(input)
  const allowed=p=>roots.some(root=>norm(p)===norm(root)||norm(p).startsWith(norm(root.endsWith(path.sep)?root:root+path.sep)))
  if(!allowed(clean))return null
  try{
    const real=await fs.realpath(clean)
    return allowed(real)&&(await fs.stat(real)).isDirectory()?real:null
  }catch{return null}
}
// Never run an executable, script or shortcut via a filename supplied in chat.
const readable=/\.(?:pdf|txt|md|csv|json|log|png|jpe?g|webp|gif|bmp|mp4|webm|mov|mp3|wav)$/i
async function localFile(input,roots){
  if(typeof input!=='string'||!path.isAbsolute(input)||/[\x00-\x1f*?"<>|]|[. ]$/.test(input)||input.slice(2).includes(':'))return
  const parent=await directory(path.dirname(input),roots)
  if(!parent)return
  try{
    const file=path.join(parent,path.basename(input))
    if(!(await fs.lstat(file)).isFile())return
    const real=await fs.realpath(file)
    if(norm(real)!==norm(file))return
    return real
  }catch{}
}
async function findFolders(query,options={}){
  if(typeof query!=='string'||!query.trim()||query.length>500||/[\x00-\x1f*?"<>|]/.test(query))throw Error('请输入有效的本机目录名')
  const roots=options.roots||fixed()
  const file=options.file===true
  const exact=path.isAbsolute(query)
  if(exact){
    const dir=await (file?localFile:directory)(query,roots)
    return {paths:dir?[dir]:[],scanned:0,limited:false}
  }
  if(query.includes(':')||query.split(/[\\/]/).some(s=>s==='..'||s==='.'))throw Error('请提供本地目录名或完整路径')
  const parts=query.split(/[\\/]+/).filter(Boolean)
  if(!parts.length)throw Error('请提供目录名')
  const leaf=norm(parts.at(-1)),suffix=norm(path.join(...parts))
  const seen=new Set(),matches=new Map(),near=new Map()
  const deadline=Date.now()+(options.ms||4500)
  let scanned=0,limited=false
  const match=p=>{
    const n=norm(path.basename(p)),key=norm(p)
    if(n===leaf&&(parts.length===1||key.endsWith(path.sep+suffix)))matches.set(key,p)
    else if(leaf.length>=2&&n.includes(leaf)&&near.size<10)near.set(key,p)
  }
  const walk=async(starts,depth,cap)=>{
    let queue=[]
    for(const p of starts){
      const real=await directory(p,roots)
      if(real){if(!file)match(real);queue.push(real)}
    }
    for(let level=0;level<depth&&queue.length;level++){
      const next=[]
      for(let i=0;i<queue.length;i+=24){
        if(Date.now()>deadline||scanned>=cap||matches.size>=12){limited=true;return}
        await Promise.all(queue.slice(i,i+24).map(async dir=>{
          const id=norm(dir)
          if(seen.has(id))return
          seen.add(id);scanned++
          let entries
          try{entries=await fs.readdir(dir,{withFileTypes:true})}catch{return}
          for(const ent of entries){
            if(file&&ent.isFile()&&!ent.name.startsWith('.'))match(path.join(dir,ent.name))
            if(!ent.isDirectory()||ent.isSymbolicLink()||skip.test(ent.name))continue
            const child=path.join(dir,ent.name)
            if(!file)match(child)
            if(next.length<18000)next.push(child)
            else limited=true
          }
        }))
      }
      if(!options.wide&&matches.size&&level>=3)break
      if(options.wide&&level===depth-1&&next.length)limited=true
      queue=next
    }
  }
  const projects=(options.projects||[]).filter(x=>typeof x==='string'&&path.isAbsolute(x)).slice(0,12)
  if(file&&!options.wide&&projects[0]){
    const direct=await localFile(path.join(projects[0],...parts),roots)
    if(direct)return {paths:[direct],scanned:1,limited:false}
    await walk([projects[0]],12,6000)
    if(matches.size||limited)return {paths:[...matches.values()].slice(0,12),scanned,limited}
  }
  const seeds=new Set(projects)
  for(const project of projects){
    let p=project
    for(let i=0;i<3;i++){
      p=path.dirname(p)
      if(p!==path.parse(p).root)seeds.add(p)
    }
  }
  for(const root of roots){
    for(const child of ['Desktop','Documents','Study','Work','Projects','桌面','文档'])seeds.add(path.join(root,child))
    if(parts.length>1)seeds.add(path.join(root,...parts))
  }
  for(const p of options.personal||[])seeds.add(p)
  await walk([...seeds],7,file?9500:4700)
  if(Date.now()<deadline)await walk(roots,!options.wide&&matches.size?2:9,14500)
  else limited=true

  const pick=matches.size?matches:near
  return {paths:[...pick.values()].sort((a,b)=>a.length-b.length||a.localeCompare(b)).slice(0,12),scanned,limited,approx:!matches.size&&near.size>0}
}
module.exports={findFolders,directory,fixed,localFile,readable}
