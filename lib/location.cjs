'use strict'
const fs=require('node:fs'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const storage=require('./storage.cjs')
function inside(parent,file){
  const rel=path.relative(parent,file)
  return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep)
}
function target(home,parent){
  const base=fs.realpathSync.native(parent)
  if(process.platform==='win32'&&!/^[A-Z]:\\/i.test(base))throw Error('请使用本地磁盘')
  if(!fs.statSync(base).isDirectory()||inside(fs.realpathSync.native(home),base))throw Error('不能将存储区放在原存档内')
  const dest=path.join(base,'Harness')
  if(fs.existsSync(dest))throw Error('此处已有 Harness 文件夹，请选择其他父目录。不会合并或覆盖。')
  fs.accessSync(base,fs.constants.W_OK)
  return dest
}
function save(file,home,pending=null){
  if(pending&&target(home,path.dirname(pending))!==pending)throw Error('路径已变化，请重新选择')
  const tmp=file+'.'+randomUUID()
  fs.writeFileSync(tmp,JSON.stringify({home,pending}),{flag:'wx',flush:true})
  fs.renameSync(tmp,file)
}
function resolveLocation(file,legacy,initial=storage.defaultHome,python='python'){
  const known=fs.existsSync(file)
  const {home,pending}=known?JSON.parse(fs.readFileSync(file,'utf8')):{home:initial}
  if(!path.isAbsolute(home)||(known&&!fs.existsSync(path.join(home,storage.marker))))throw Error('存档不可用，请检查磁盘和访问权限。未创建空账户。')
  const meta=storage.prepare(legacy,home)
  if(!pending)return {home,meta}
  try{
    if(target(home,path.dirname(pending))!==pending)throw Error('目标位置发生变化')
    const next=storage.prepare(home,pending,{meta,python})
    save(file,pending)
    return {home:pending,meta:next}
  }catch(e){
    save(file,home)
    return {home,meta,error:'迁移未完成，仍使用原存档。'+e.message}
  }
}
function remapHistory(value,name,id,home,meta){
  if(!value)return value
  for(const origin of [meta.origin,...(meta.previous||[])]){
    if(['sessions','lastView','preferences'].includes(name))value=storage.remap(value,origin,home,id)
  }
  if(!meta.keys||!['sessions','lastView'].includes(name)&&!/^(dialog|draft|version)-/.test(name))return value
  const rows=JSON.parse(value),field=name.startsWith('dialog-')?'key':'projectKey'
  let changed=false
  for(const row of rows){
    const next=meta.keys[row?.[field]]
    if(typeof next!=='string')continue
    row[field]=next
    if(row.permission==='full')row.permission='default'
    changed=true
  }
  return changed?JSON.stringify(rows):value
}
module.exports={resolveLocation,target,save,remapHistory}
