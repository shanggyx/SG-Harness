'use strict'
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto')
const {Readable}=require('node:stream')
const digest=bytes=>require('node:crypto').createHash('sha256').update(bytes).digest('hex')
const {subkey,open,seal}=require('./crypto.cjs')
const chunk=1024*1024,limit=1024*chunk
const valid=id=>typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id)
function mediaType(head,name=""){
  const h=head.toString('latin1',0,32)
  if(h.startsWith('\x89PNG\r\n\x1a\n'))return 'image/png'
  if(h.startsWith('\xff\xd8\xff'))return 'image/jpeg'
  if(/^GIF8[79]a/.test(h))return 'image/gif'
  if(h.startsWith('RIFF')&&h.slice(8,12)==='WEBP')return 'image/webp'
  if(h.startsWith('RIFF')&&h.slice(8,12)==='WAVE')return 'audio/wav'
  if(h.startsWith('fLaC'))return 'audio/flac'
  if(h.slice(4,8)==='ftyp'&&(h.slice(8,12)==='M4A '||/\.m4a$/i.test(name)))return 'audio/mp4'
  if(h.startsWith('\x1a\x45\xdf\xa3')&&/\.weba$/i.test(name))return 'audio/webm'
  if(h.startsWith('ID3')||head[0]===255&&(head[1]&0xe0)===0xe0)return 'audio/mpeg'
  if(h.startsWith('OggS'))return 'audio/ogg'
  if(h.startsWith('\x1a\x45\xdf\xa3')&&head.subarray(0,512).includes('webm'))return 'video/webm'
  if(h.slice(4,8)==='ftyp'&&/^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash|qt  )/.test(h.slice(8)))return 'video/mp4'
  if(h.startsWith('PK\x03\x04')||h.startsWith('PK\x05\x06'))return 'application/zip'
  return 'application/octet-stream'
}
function safeName(value){
  const name=String(value||'').replace(/[\\/:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,'_').slice(-160).replace(/[ .]+$/,'')
  return !name||/^(nul|prn|aux|con|com\d|lpt\d)(\.|$)/i.test(name)?'attachment.bin':name
}
class Library{
  constructor(account){
    this.root=account.file()+'.media'
    this.key=subkey(account.master,'attachments')
    this.pending=new Map()
    this.paused=new Map()
    fs.mkdirSync(this.root,{recursive:true})
    if(fs.lstatSync(this.root).isSymbolicLink())throw Error('附件目录不能是链接')
    const entries=new Set(fs.readdirSync(this.root))
    for(const name of entries){
      if(!valid(name))continue
      const marker=this.path(name,'.part'),meta=this.path(name,'.meta')
      // A killed process may leave a staging file. Only .meta commits the import.
      const tmp=this.path(name,'.meta.tmp')
      if(entries.has(name+'.meta.tmp')&&fs.lstatSync(tmp,{throwIfNoEntry:false})?.isFile())fs.unlinkSync(tmp)
      // Older builds wrote .meta directly. Recover a torn final record only
      // when the matching authenticated resume marker is still present.
      if(entries.has(name+'.part')&&fs.existsSync(meta)){
        try{open(this.key,fs.readFileSync(meta),name)}
        catch(error){
          if(error.code)continue
          const st=fs.lstatSync(meta)
          if(!st.isFile()||st.nlink!==1)continue
          try{
            const saved=JSON.parse(open(this.key,fs.readFileSync(marker),'resume:'+name))
            if(saved.id!==name||!saved.size)continue
          }catch{continue}
          fs.unlinkSync(meta)
        }
      }
      if(!fs.existsSync(meta)){
        try{
          const st=fs.lstatSync(this.path(name))
          if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)continue
          const a=JSON.parse(open(this.key,fs.readFileSync(marker),'resume:'+name))
          if(a.id!==name||st.mtimeMs<Date.now()-7*86400000||a.size>limit)throw Error('无效断点')
          const full=a.size+Math.ceil(a.size/chunk)*28
          const blocks=Math.floor(st.size/(chunk+28))
          if(st.size>full||!blocks&&st.size!==full)throw Error('没有可用的完整块')
          a.bytes=st.size===full?a.size:blocks*chunk
          if(st.size!==full&&st.size%(chunk+28))fs.truncateSync(this.path(name),blocks*(chunk+28))
          this.paused.set(name,a)
          continue
        }catch(e){
          if(e.code&&e.code!=='ENOENT')continue
          fs.unlinkSync(this.path(name))
        }
      }
      if(fs.existsSync(marker))fs.unlinkSync(marker)
    }
  }
  close(){this.key.fill(0);this.pending.clear();this.paused.clear()}
  path(id,ext=''){
    if(!valid(id))throw Error('无效附件')
    return path.join(this.root,id+ext)
  }
  begin({name,size}){
    if(!Number.isSafeInteger(size)||size<0||size>limit)throw Error('单个附件不能超过 1 GB')
    if(this.pending.size>=9)throw Error('请等待上一批附件完成')
    const id=randomUUID()
    fs.writeFileSync(this.path(id),'',{flag:'wx'})
    this.pending.set(id,{id,name:safeName(name),size,at:Date.now(),mime:'application/octet-stream',bytes:0})
    return id
  }
  transfer({name,size}){
    const found=[...this.paused.values()].find(a=>a.name===safeName(name)&&a.size===size)
    if(!found)return {id:this.begin({name,size}),offset:0}
    this.paused.delete(found.id)
    this.pending.set(found.id,found)
    return {id:found.id,offset:found.bytes}
  }
  // Compare each complete block with the re-selected source before appending.
  matches({id,offset,hash}){
    const a=this.pending.get(id)
    if(!a||!Number.isSafeInteger(offset)||offset<0||offset%chunk||offset>=a.bytes)return false
    try{
      const block=Buffer.concat([...this.read(a,offset,Math.min(a.bytes,offset+chunk)-1)])
      return digest(block)===hash
    }catch{return false}
  }
  pause(id){
    const item=this.pending.get(id)
    if(!item)return false
    if(!item.bytes){this.abort(id);return false}
    const size=item.bytes+Math.ceil(item.bytes/chunk)*28
    if(fs.statSync(this.path(id)).size!==size)fs.truncateSync(this.path(id),size)
    this.pending.delete(id)
    this.paused.set(id,item)
    return true
  }
  append({id,offset,bytes}){
    const a=this.pending.get(id)
    if(!a||a.bytes!==offset||!(bytes instanceof Uint8Array)||!bytes.length||bytes.length!==Math.min(chunk,a.size-offset))throw Error('附件分块异常')
    const buf=Buffer.from(bytes)
    if(!offset){
      a.mime=mediaType(buf,a.name)
      if(!a.mime.startsWith('video/')&&a.size>100*chunk)throw Error('单个文件、音频或图片最多 100 MB，MP4 / WebM 视频最多 1 GB')
    }
    if(!offset)fs.writeFileSync(this.path(id,'.part'),seal(this.key,Buffer.from(JSON.stringify(a)),'resume:'+id),{flag:'wx'})
    fs.appendFileSync(this.path(id),seal(this.key,buf,id+':'+offset))
    a.bytes+=buf.length
  }
  finish(id){
    const a=this.pending.get(id)
    if(!a||a.size!==a.bytes)throw Error('附件不完整')
    const {bytes,...info}=a
    const tmp=this.path(id,'.meta.tmp')
    const fd=fs.openSync(tmp,'wx',0o600)
    try{
      try{
        fs.writeFileSync(fd,seal(this.key,Buffer.from(JSON.stringify(info)),id))
        fs.fsyncSync(fd)
      }finally{fs.closeSync(fd)}
      fs.renameSync(tmp,this.path(id,'.meta'))
    }catch(e){
      try{fs.unlinkSync(tmp)}catch{}
      throw e
    }
    this.pending.delete(id)
    try{fs.unlinkSync(this.path(id,'.part'))}catch{}
    return info
  }
  abort(id){
    if(this.pending.delete(id)||this.paused.delete(id)){
      fs.unlinkSync(this.path(id))
      if(fs.existsSync(this.path(id,'.part')))fs.unlinkSync(this.path(id,'.part'))
    }
  }
  get(id){
    const info=JSON.parse(open(this.key,fs.readFileSync(this.path(id,'.meta')),id))
    const stat=fs.lstatSync(this.path(id))
    if(!stat.isFile()||stat.size!==info.size+28*Math.ceil(info.size/chunk))throw Error('附件已损坏')
    return info
  }
  list(){
    const result=[]
    for(const file of fs.readdirSync(this.root))if(file.endsWith('.meta')){
      const id=file.slice(0,-5)
      try{result.push(this.get(id))}catch{result.push({id,name:'附件损坏',size:0,mime:'',broken:true})}
    }
    return result.sort((a,b)=>b.at-a.at)
  }
  *read({id,size},start=0,end=size-1){
    const fd=fs.openSync(this.path(id),'r')
    try{
      for(let i=Math.floor(start/chunk);i*chunk<=end;i++){
        const offset=i*chunk,b=Buffer.alloc(Math.min(chunk,size-offset)+28)
        if(fs.readSync(fd,b,0,b.length,i*(chunk+28))!==b.length)throw Error('附件不完整')
        yield open(this.key,b,id+':'+offset).subarray(Math.max(0,start-offset),end-offset+1)
      }
    }finally{fs.closeSync(fd)}
  }
  async export(id,file){
    const a=this.get(id)
    const stream=fs.createWriteStream(file,{flags:'wx'})
    let created=false
    stream.once('open',()=>{created=true})
    try{await require('node:stream/promises').pipeline(Readable.from(this.read(a)),stream)}
    catch(err){if(created)fs.unlinkSync(file);throw err}
  }
  remove(id){
    fs.unlinkSync(this.path(id,'.meta'))
    if(fs.existsSync(this.path(id)))fs.unlinkSync(this.path(id))
  }
  response(req,id){
    const info=this.get(id),size=info.size,range=req.headers.get('range')
    if(!/^(image|video|audio)\//.test(info.mime))return new Response(null,{status:404})
    const headers={'Access-Control-Allow-Origin':'null','Content-Type':info.mime,'Accept-Ranges':'bytes','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}
    let start=0,end=size-1
    if(range){
      const match=/^bytes=(\d*)-(\d*)$/.exec(range)
      if(match){
        start=match[1]?Number(match[1]):Math.max(0,size-Number(match[2]))
        if(match[1]&&match[2])end=Math.min(end,Number(match[2]))
      }
      if(!match||start>end)return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+size}})
      headers['Content-Range']='bytes '+start+'-'+end+'/'+size
    }
    headers['Content-Length']=String(end-start+1)
    const body=req.method==='HEAD'?null:Readable.toWeb(Readable.from(this.read(info,start,end),{objectMode:false,signal:req.signal}),{strategy:{highWaterMark:2}})
    return new Response(body,{status:range?206:200,headers})
  }
}
module.exports={Library,chunk,limit,mediaType}
