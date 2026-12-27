'use strict'
// The renderer only receives opaque row ids. Every path comes from the OS picker,
// the exact preview, or an authenticated receipt for the current local account.
const fs=require('node:fs'),io=fs.promises,path=require('node:path')
const {randomUUID}=require('node:crypto')
const {seal,open,subkey}=require('./crypto.cjs')
const formats={
  '文档':'txt md rtf pdf doc docx odt ppt pptx xls xlsx csv ods odp epub',
  '图片':'png jpg jpeg gif bmp webp avif tif tiff heic dng',
  '音频':'wav mp3 flac m4a ogg aac opus',
  '视频':'mp4 mkv avi mov webm wmv flv',
  '压缩包':'zip 7z rar tar gz bz2 xz',
  '文本数据':'log json jsonl yaml yml xml tsv'
}
const allowed=new Map(Object.entries(formats).flatMap(([type,exts])=>exts.split(' ').map(ext=>[ext,type])))
const names={type:'按类型整理',month:'按月份整理',ext:'按格式整理',trash:'移到可恢复区',undo:'撤销整理'}
const fold=p=>path.resolve(p).toLowerCase()
const within=(p,base)=>{const rel=path.relative(base,p);return !rel||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep))}
const identity=st=>String(st.dev)+':'+String(st.ino)
const stamp=st=>[identity(st),st.size,st.mtimeNs].join(':')
const isWin=process.platform==='win32'
let native
function system(){
 if(!native){
  const api=require('koffi').load('kernel32.dll')
  native={fixed:api.func('unsigned int __stdcall GetDriveTypeW(str16)'),
   attrs:api.func('unsigned int __stdcall GetFileAttributesW(str16)'),
   move:api.func('int __stdcall MoveFileW(str16, str16)')}
 }
 return native
}
function safeName(s){
 return typeof s==='string'&&s.length>0&&s.length<=200&&!/^[.$]|[. ]$|[\\/:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]|^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s)
}
function visible(p){
 // Hidden, system and reparse-point items (including cloud placeholders) stay put.
 return !isWin||!(system().attrs(p)&(2|4|1024))
}
async function folder(p,expected){
 const st=await io.lstat(p,{bigint:true})
 if(!st.isDirectory()||st.isSymbolicLink()||!visible(p)||fold(await io.realpath(p))!==fold(p)||expected&&identity(st)!==expected)throw Error('目录已变化或包含链接，请重新选择')
 return identity(st)
}
async function file(p,expected){
 const st=await io.lstat(p,{bigint:true})
 if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1n||!visible(p)||expected&&stamp(st)!==expected)throw Error('文件已变动、被链接或不可移动，请重新选择')
 return st
}
async function missing(p){
 try{await io.lstat(p);return false}catch(e){if(e.code==='ENOENT')return true;throw e}
}
async function move(src,dest,signature){
 await file(src,signature)
 if(!(await missing(dest)))throw Error('同名目标已存在，未覆盖')
 if(isWin){
  // Unlike rename(), MoveFileW will fail if the destination exists.
  if(!system().move(src,dest))throw Error('文件可能被占用或目标重名，未覆盖')
 }else{
  await io.link(src,dest)
  if(stamp(await io.lstat(src,{bigint:true}))!==signature)throw Error('文件变化，保留原件')
  await io.unlink(src)
 }
}
function receipts(accounts){
 const id=accounts.user.id
 if(id!=='owner'&&!/^[a-f0-9-]{36}$/i.test(id))throw Error('账户已变化')
 const f=path.join(accounts.root,'moves-'+id+'.bin'),key=subkey(accounts.master,'local-moves-v1'),aad='shelf/'+id
 return {
  read(){
   try{
    const info=fs.lstatSync(f)
    if(!info.isFile()||info.isSymbolicLink()||info.size>8*1024*1024)throw Error()
    return JSON.parse(open(key,fs.readFileSync(f),aad).toString())
   }catch(e){if(e.code==='ENOENT')return [];throw Error('无法校验整理记录，操作已停止')}
  },
  write(list){
   const tmp=f+'.'+randomUUID()+'.tmp'
   fs.writeFileSync(tmp,seal(key,JSON.stringify(list.slice(0,20)),aad),{flag:'wx',flush:true})
   fs.renameSync(tmp,f)
  },
  close(){key.fill(0)}
 }
}
function createShelf({pick,blocked=()=>[],available=()=>true,now=Date.now}){
 let ticket=null,listing=null,busy=false
 const id=()=>randomUUID()
 function expired(x,a,token){
  return !x||x.generation!==a.generation||x.user!==a.user.id||x.token!==token||x.until<=now()
 }
 function bound(a){return {generation:a.generation,user:a.user.id,token:id(),until:now()+300000}}
 async function base(p,expected){
  if(typeof p!=='string'||!path.isAbsolute(p)||p.length>950||/[\x00-\x1f\u202a-\u202e]/.test(p))throw Error('请选择本机目录')
  const dir=path.resolve(p),drive=path.parse(dir).root
  if(dir===drive||isWin&&(!/^[A-Z]:[\\/]$/i.test(drive)||dir.slice(2).includes(':')||system().fixed(drive)!==3))throw Error('只可选择本机固定磁盘上的子文件夹')
  if(blocked().filter(Boolean).some(b=>within(dir,b))||dir.slice(drive.length).split(path.sep).some(s=>/^[.$]|^(?:node_modules|AppData|System Volume Information|WindowsApps|Windows|ProgramData|__pycache__|Recovery)$/i.test(s)))throw Error('不能整理应用数据、系统或隐藏目录')
  return folder(dir,expected)
 }
 const dirs=(r,a)=>({from:path.join(r.root,a.name),to:path.join(r.root,a.bucket,a.name),sub:path.join(r.root,a.bucket)})
 async function check(r,a,undo){
  if(!safeName(a.name)||!safeName(a.bucket)||!allowed.has(path.extname(a.name).slice(1).toLowerCase()))throw Error('无效的整理记录')
  const {from,to,sub}=dirs(r,a)
  const present=!(await missing(sub))
  if(present)await folder(sub,a.parent)
  if(undo&&!present)throw Error('目标目录已变更')
  await file(undo?to:from,a.signature)
  if(!(await missing(undo?from:to)))throw Error('存在同名文件，未覆盖。请排除该项或调整文件名')
 }
 function preview(accounts,record,undo){
  ticket={...bound(accounts),record,undo}
  return {token:ticket.token,until:ticket.until,mode:undo?'undo':record.mode,label:undo?'恢复到原位置':names[record.mode],
   root:record.root,items:record.items.map(a=>({name:a.name,bucket:a.bucket,size:a.size}))}
 }
 async function perform(accounts,data,store){
  const op=data.op
  if(op==='cancel'){if(ticket?.token===data.token)ticket=null;return true}
  if(op==='history')return store.read().map(r=>({id:r.id,time:r.time,count:r.items.length,label:names[r.mode],root:r.root,partial:!!r.partial}))
  if(op==='pick'){
   listing=ticket=null
   const selected=await pick()
   if(!selected)return null
   const root=path.resolve(selected),rootID=await base(root)
   const all=await io.readdir(root,{withFileTypes:true}),rows=[]
   for(const e of all){
    if(rows.length>=2000)break
    const name=e.name,ext=path.extname(name).slice(1).toLowerCase()
    if(!allowed.has(ext)||!safeName(name)||!e.isFile()||/password|secret|account.?key|credential|登录密码|私钥|口令|密钥/i.test(name))continue
    const st=await file(path.join(root,name)).catch(()=>null)
    if(!st)continue
    const d=new Date(Number(st.mtimeMs)),month=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')
    rows.push({id:id(),name,ext,size:Number(st.size),type:allowed.get(ext),month,signature:stamp(st)})
   }
   listing={...bound(accounts),root,rootID,rows}
   return {token:listing.token,root,skipped:all.length-rows.length,items:rows.map(({signature,...row})=>row)}
  }
  if(op==='prepare'){
   ticket=null
   const {mode,ids}=data
   if(expired(listing,accounts,data.token))throw Error('选择已过期，请重选目录')
   if(!['type','month','ext','trash'].includes(mode)||!Array.isArray(ids)||!ids.length||ids.length>200||new Set(ids).size!==ids.length)throw Error('每次请选择 1 至 200 份文件')
   const selected=new Set(ids),rows=listing.rows.filter(r=>selected.has(r.id))
   if(rows.length!==ids.length)throw Error('选择已改变，请重新预览')
   const token=id(),trash='可恢复移除-'+new Date(now()).toISOString().slice(0,10)+'-'+token.slice(0,8)
   const r={root:listing.root,rootID:listing.rootID,id:token,time:now(),mode,items:rows.map(a=>({
    name:a.name,size:a.size,signature:a.signature,bucket:mode==='trash'?trash:mode==='ext'?a.ext.toUpperCase():a[mode]
   }))}
   await base(r.root,r.rootID)
   for(const a of r.items)await check(r,a,false)
   return preview(accounts,r,false)
  }
  if(op==='undo'){
   ticket=null
   const r=store.read().find(r=>r.id===data.id)
   if(!r)throw Error('这条记录已撤销或不存在')
   await base(r.root,r.rootID)
   if(r.partial){
    const moved=[]
    for(const a of r.items){
     if(!(await missing(dirs(r,a).from))){
      await file(dirs(r,a).from,a.signature)
      continue
     }
     moved.push(a)
    }
    if(!moved.length){
     store.write(store.read().filter(o=>o.id!==r.id))
     throw Error('已核实所有文件均在原位置，无须恢复')
    }
    r.items=moved
   }
   for(const a of r.items)await check(r,a,true)
   return preview(accounts,r,true)
  }
  if(op!=='apply')throw Error('未知整理操作')
  const pending=ticket
  if(expired(pending,accounts,data.token)||data.confirm!==true)throw Error('预览已过期或未确认，请再次核对')
  listing=ticket=null
  if(!available())throw Error('请等待当前任务结束后再次预览')
  const {record:r,undo}=pending
  const previous=store.read()
  const others=previous.filter(x=>x.id!==r.id)
  await base(r.root,r.rootID)
  for(const a of r.items)await check(r,a,undo)
  const made=[],done=[]
  try{
   for(const a of r.items){
    const {sub}=dirs(r,a)
    if(!undo&&await missing(sub)){
     await base(r.root,r.rootID)
     await io.mkdir(sub)
     made.push(sub)
    }
    a.parent=await folder(sub,a.parent)
    if(made.includes(sub))a.created=true
   }
   // Save recovery information before the first move. A restart checks which items moved.
   store.write([{...r,partial:true},...others])
   for(const a of r.items){
    await base(r.root,r.rootID)
    const {from,to,sub}=dirs(r,a)
    await folder(sub,a.parent)
    if(accounts.expired?.()||!available())throw Error('会话或任务状态已变更')
    await move(undo?to:from,undo?from:to,a.signature)
    done.push(a)
   }
   store.write(undo?others:[{...r,partial:false},...others])
  }catch(e){
   let pendingRecovery=false
   for(const a of done.reverse()){
    try{
     await base(r.root,r.rootID)
     const {from,to,sub}=dirs(r,a)
     await folder(sub,a.parent)
     await move(undo?from:to,undo?to:from,a.signature)
    }catch{pendingRecovery=true}
   }
   if(!pendingRecovery)store.write(previous)
   for(const sub of made){
    const a=r.items.find(v=>dirs(r,v).sub===sub&&v.parent)
    if(a)try{await base(r.root,r.rootID);await folder(sub,a.parent);await io.rmdir(sub)}catch{}
   }
   if(pendingRecovery)throw Error('部分文件已移动，请通过最近操作检查并恢复，未覆盖其他文件')
   throw e
  }
  if(undo)for(const a of r.items.filter(a=>a.created)){
   const {sub}=dirs(r,a)
   try{await base(r.root,r.rootID);await folder(sub,a.parent);await io.rmdir(sub)}catch{} // never recursive
  }
  return {id:r.id,count:done.length,label:undo?'已恢复':r.mode==='trash'?'已移至可恢复区':'已整理',root:r.root}
 }
 return async function handle(accounts,data={}){
  if(!accounts.user||!accounts.master)throw Error('请先登录')
  if(busy)throw Error('文件操作进行中，请稍候')
  const store=receipts(accounts)
  busy=true
  try{return await perform(accounts,data,store)}
  finally{busy=false;store.close()}
 }
}
module.exports={createShelf}
