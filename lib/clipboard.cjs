'use strict'
const fs=require('node:fs'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const {chunk,limit,mediaType}=require('./assets.cjs')
const HDROP=15
let native,transfer
const copies=new Map()
function api(){
  if(native)return native
  const ffi=require('koffi')
  const dll=n=>ffi.load(path.join(process.env.SystemRoot,'System32',n+'.dll'))
  const ui=dll('user32'),shell=dll('shell32'),k=dll('kernel32')
  return native={
    png:ui.func('unsigned int RegisterClipboardFormatW(const char16_t *)')('PNG'),
    sequence:ui.func('unsigned int GetClipboardSequenceNumber()'),
    has:ui.func('int IsClipboardFormatAvailable(unsigned int)'),
    open:ui.func('int OpenClipboard(void *)'),close:ui.func('int CloseClipboard()'),
    empty:ui.func('int EmptyClipboard()'),read:ui.func('void *GetClipboardData(unsigned int)'),
    write:ui.func('void *SetClipboardData(unsigned int, void *)'),
    query:shell.func('unsigned int DragQueryFileW(void *,unsigned int,void *,unsigned int)'),
    alloc:k.func('void *GlobalAlloc(unsigned int,size_t)'),free:k.func('void *GlobalFree(void *)'),
    lock:k.func('void *GlobalLock(void *)'),unlock:k.func('int GlobalUnlock(void *)'),
    hwnd:win=>ffi.decode(win.getNativeWindowHandle(),'void *'),
    // Electron disallows external ArrayBuffers. Copy into the locked HDROP allocation.
    copy:(ptr,buf)=>ffi.encode(ptr,'uint8_t',buf,buf.length)
  }
}
function paths(handle){
  const {query}=api(),n=query(handle,0xffffffff,null,0)
  if(n>9)throw Error('每条消息最多 9 个附件')
  return Array.from({length:n},(_,i)=>{
    const len=query(handle,i,null,0)
    if(!len||len>32767)throw Error('无法识别文件路径')
    const buf=Buffer.alloc((len+1)*2)
    if(query(handle,i,buf,len+1)!==len)throw Error('无法读取剪贴板文件')
    return buf.toString('utf16le',0,len*2)
  })
}
function dropHandle(files){
  const sys=api(),bytes=Buffer.concat([Buffer.alloc(20),Buffer.from(files.join('\0')+'\0\0','utf16le')])
  bytes.writeUInt32LE(20,0)
  bytes.writeUInt32LE(1,16)
  const h=sys.alloc(0x42,bytes.length)
  if(!h)throw Error('剪贴板内存不足')
  try{
    const ptr=sys.lock(h)
    if(!ptr)throw Error('无法锁定剪贴板')
    try{sys.copy(ptr,bytes)}finally{sys.unlock(h)}
    return h
  }catch(e){sys.free(h);throw e}
}
function capture(){
  transfer=null
  if(process.platform!=='win32')return null
  const sys=api()
  let files
  if(sys.has(HDROP)){
    if(!sys.open(null))return null
    try{
      const value=sys.read(HDROP)
      if(value)files=paths(value)
    }finally{sys.close()}
    if(!files?.length)return null
  }else if(!sys.has(8)&&!sys.has(17)&&!(sys.png&&sys.has(sys.png)))return null
  const id=randomUUID()
  transfer={files,id,at:Date.now(),sequence:sys.sequence()}
  setTimeout(()=>{if(transfer?.id===id)transfer=null},4000).unref()
  return id
}
async function importFiles(store,files,slots){
  if(!Number.isInteger(slots)||slots<files.length||files.length>9)throw Error('每条消息最多 9 个附件')
  const out=[]
  try{
    for(const source of files){
      let file,id
      try{
        const image=Buffer.isBuffer(source)
        if(!image){
          if(!/^[a-z]:[\\/]/i.test(source)||!(await fs.promises.lstat(source)).isFile())throw Error('请选择本地文件，文件夹请先压缩')
          file=await fs.promises.open(source,'r')
        }
        const size=image?source.length:(await file.stat()).size
        if(size>limit)throw Error('单个附件不能超过 1 GB')
        const meta={size,name:image?'截图-'+Date.now()+'.png':path.basename(source)}
        let transfer=store.transfer(meta)
        id=transfer.id
        for(let offset=0;offset<size;offset+=chunk){
          const n=Math.min(chunk,size-offset)
          const bytes=image?source.subarray(offset,offset+n):Buffer.alloc(n)
          if(file&&(await file.read(bytes,0,n,offset)).bytesRead!==n)throw Error('复制期间文件已变化')
          if(offset<transfer.offset){
            const hash=require('node:crypto').createHash('sha256').update(bytes).digest('hex')
            if(store.matches({id,offset,hash}))continue
            store.abort(id)
            id=store.begin(meta)
            transfer.offset=0
            offset=-chunk
            continue
          }
          store.append({id,offset,bytes})
        }
        out.push(store.finish(id))
      }catch(e){if(id)store.pause(id);throw e}
      finally{await file?.close()}
    }
    return out
  }catch(e){for(const a of out)store.remove(a.id);throw e}
}
async function paste(store,{token,slots},electron=require('electron')){
  const batch=transfer
  transfer=null
  if(!batch||token!==batch.id||Date.now()-batch.at>4000)throw Error('请重新粘贴')
  if(batch.files)return importFiles(store,batch.files,slots)
  if(!Number.isInteger(slots)||slots<1)throw Error('每条消息最多 9 个附件')
  if(batch.sequence!==api().sequence())throw Error('剪贴板内容已变化，请重新粘贴')
  // Electron 44 exposes native bitmaps as PNG through async ClipboardItems.
  let blob
  try{
    const items=await electron.clipboard.read()
    const item=items.find(entry=>entry.types.includes('image/png'))
    if(item)blob=await item.getType('image/png')
  }catch{throw Error('读取剪贴板图片失败，请重新复制后粘贴')}
  if(!blob?.size)throw Error('无法识别剪贴板图片，请复制图片文件或拖入附件')
  if(blob.size>limit)throw Error('单个附件不能超过 1 GB')
  const png=Buffer.from(await blob.arrayBuffer())
  if(mediaType(png)!=='image/png')throw Error('剪贴板图片格式无效，请重新复制')
  return importFiles(store,[png],slots)
}
function clean(file){
  if(!copies.has(file))return
  try{fs.unlinkSync(file)}catch(e){if(e.code!=='ENOENT')return}
  try{fs.rmdirSync(path.dirname(file))}catch{}
  clearTimeout(copies.get(file))
  copies.delete(file)
}
function clear(){transfer=null;for(const file of copies.keys())clean(file)}
async function copy(store,id,win,temp,asImage,electron=require('electron')){
  const a=store.get(id)
  if(asImage){
    if(!a.mime.startsWith('image/')||a.size>100*1024*1024)throw Error('图片超过 100 MB 或格式不支持，请复制文件')
    const {nativeImage,clipboard,ClipboardItem}=electron
    const img=nativeImage.createFromBuffer(Buffer.concat([...store.read(a)]))
    if(img.isEmpty())throw Error('无法解码，请复制文件')
    try{
      const png=new Blob([img.toPNG()],{type:'image/png'})
      await clipboard.write([new ClipboardItem({'image/png':png})])
    }catch{throw Error('图片复制失败，请重试或选择「复制文件」')}
    return
  }
  const sys=api()
  const folder=fs.mkdtempSync(path.join(temp,'sg-copy-')),file=path.join(folder,a.name)
  if(path.dirname(file)!==folder)throw Error('文件名无效')
  copies.set(file,setTimeout(()=>clean(file),600000).unref())
  try{
    await store.export(id,file)
    if(!sys.open(sys.hwnd(win)))throw Error('剪贴板正忙')
    let h
    try{
      h=dropHandle([file])
      if(!sys.empty()||!sys.write(HDROP,h))throw Error('无法复制文件')
      h=null
    }finally{if(h)sys.free(h);sys.close()}
  }catch(e){clean(file);throw e}
}
module.exports={capture,paste,copy,clear,dropHandle,paths,api,importFiles}
