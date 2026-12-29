'use strict'
const fs=require('node:fs'),path=require('node:path')
const {randomUUID}=require('node:crypto')
const storage=require('./storage.cjs')
// The shell can resolve a new Windows profile before its Roaming directory
// exists. Electron rejects that path until it exists. Ask Windows for its
// configured location without asking the shell to create any directories.
function windowsRoaming(){
  if(process.platform!=='win32')return ''
  const shell=require('koffi').load(path.join(process.env.SystemRoot,'System32','shell32.dll'))
  const get=shell.func('int32_t __stdcall SHGetFolderPathW(void *,int,void *,uint32_t,void *)')
  const buf=Buffer.alloc(260*2)
  const APPDATA=0x1a,DONT_VERIFY=0x4000
  return get(null,APPDATA|DONT_VERIFY,null,0,buf)===0?buf.toString('utf16le').split('\0')[0]:''
}
function roamingDirectory(app,{lookup=windowsRoaming,env=process.env,profile=require('node:os').homedir()}={}){
  try{
    const dir=app.getPath('appData')
    if(dir&&path.isAbsolute(dir))return {dir}
  }catch{}
  let known
  try{known=lookup()}catch{}
  const conventional=path.join(profile,'AppData','Roaming')
  const declared=env.APPDATA
  // A stale/redirected profile must not silently acquire a second vault.
  const roots=[known,declared,!known&&!declared&&conventional].filter(d=>d&&path.isAbsolute(d))
  const unique=roots.filter((d,i)=>roots.findIndex(other=>!path.relative(d,other))===i)
  const marked=unique.filter(d=>fs.lstatSync(path.join(d,'Harness.location.json'),{throwIfNoEntry:false}))
  if(marked.length>1)throw Error('找到多个 Harness.location.json，请核对 Windows 漫游目录。未切换存档。')
  const dir=marked[0]||known
  if(!marked.length){
    if(!dir||!path.isAbsolute(dir)||path.relative(dir,conventional)||declared&&(!path.isAbsolute(declared)||path.relative(dir,declared))||!fs.statSync(profile).isDirectory())
      throw Error('无法确认当前 Windows 用户的漫游目录。请检查用户配置和 Harness.location.json。未创建空账户。')
    fs.mkdirSync(dir,{recursive:true})
  }
  app.setPath('appData',dir)
  return {dir,requirePointer:!!marked.length}
}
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
function resolveLocation(file,legacy,initial=storage.defaultHome,python='python',{instanceRoot,onLocation,requirePointer=false}={}){
  const known=requirePointer||!!fs.lstatSync(file,{throwIfNoEntry:false})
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
    if(['sessions','lastView','preferences','projectInputs'].includes(name))value=storage.remap(value,origin,home,id)
  }
  if(!meta.keys||!['sessions','lastView','projectInputs'].includes(name)&&!/^(dialog|draft|version)-/.test(name))return value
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
module.exports={roamingDirectory,configDirectory,resolveLocation,target,save,remapHistory}
