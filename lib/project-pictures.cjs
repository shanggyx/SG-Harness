'use strict'
const fs=require('node:fs/promises'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const {mediaType}=require('./assets.cjs')

// Issue opaque handles only for files inventoried by the current workspace.
// No renderer-supplied path is ever opened, and no duplicate goes into the vault.
class ProjectPictures{
  items=new Map()
  refresh({workspace,projectKey,files}){
    const previous=new Map()
    for(const [id,item] of this.items){
      if(item.workspace===workspace&&item.projectKey===projectKey)previous.set(item.relative,id)
    }
    this.items.clear()
    for(const file of files){
      const relative=file.path
      if(!/\.(png|jpe?g|webp|gif)$/i.test(relative)||relative.includes(':')||
         relative.split(/[\\/]/).some(p=>!p||p==='.'||p==='..'))continue
      file.picture=previous.get(relative)||randomUUID()
      this.items.set(file.picture,{workspace,projectKey,relative})
    }
  }
  async open(id){
    const item=this.items.get(id)
    if(!item)throw Error('图片已失效')
    const root=await fs.realpath(item.workspace)
    const file=path.join(root,item.relative)
    if(await fs.realpath(file)!==file)throw Error('不能预览链接文件')
    const handle=await fs.open(file,'r')
    try{
      const {size}=await handle.stat()
      if(size>100*1024*1024)throw Error('项目图片超过 100 MB')
      const bytes=Buffer.alloc(size)
      for(let offset=0;offset<size;){
        const {bytesRead}=await handle.read(bytes,offset,size-offset,offset)
        if(!bytesRead)throw Error('文件已变化')
        offset+=bytesRead
      }
      const mime=mediaType(bytes)
      if(!mime.startsWith('image/')||item!==this.items.get(id))throw Error('图片不可用')
      const meta={id,name:path.basename(file),size,mime}
      return {
        get:()=>meta,
        *read(){yield bytes},
        export:(_,to)=>fs.writeFile(to,bytes,{flag:'wx'}),
        response:req=>new Response(req.method==='HEAD'?null:bytes,{headers:{
          'Content-Type':mime,'Content-Length':String(size),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'
        }})
      }
    }finally{await handle.close()}
  }
}
module.exports=ProjectPictures
