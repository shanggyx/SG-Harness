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
function resolveLocation(file,legacy,initial=storage.defaultHome,python='python',{instanceRoot,onLocation}={}){
  const known=fs.existsSync(file)
  let location={home:initial}
  if(known){
    try{location=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''))}
    catch{throw Error('无法读取存储位置文件 '+file+'。请检查权限或恢复此文件。未创建空账户。')}
  }
  if(!location||typeof location.home!=='string'||!path.isAbsolute(location.home))throw Error('存档路径无效，请检查 '+file)
  const {home,pending}=location
  onLocation?.(home)
  if(known&&!fs.existsSync(path.join(home,storage.marker)))throw Error('存档不可用，请检查磁盘和访问权限。未创建空账户。')
  const meta=storage.prepare(legacy,home,null,instanceRoot)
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
// This optional pointer is independent of the account vault. A stale one must
// not block sign-in or make us silently load another project's configuration.
function configDirectory(folder){
  const link=path.join(folder,'config-source.json')
  try{
    const {directory}=JSON.parse(fs.readFileSync(link,'utf8').replace(/^\uFEFF/,''))
    if(typeof directory==='string'&&/^[a-z]:[\\/]/i.test(directory)&&fs.statSync(directory).isDirectory())return directory
  }catch(e){
    if(e.code!=='ENOENT')console.warn('无法读取外部配置位置，使用当前账户的配置目录。')
  }
  return folder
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
module.exports={configDirectory,resolveLocation,target,save,remapHistory}
