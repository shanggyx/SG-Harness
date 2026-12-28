'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {createHash,randomUUID}=require('node:crypto')
const {execFileSync}=require('node:child_process')
// Keep the default per Windows user, even on machines with extra drives.
function localData(env=process.env,profile=require('node:os').homedir()){
  const base=env.LOCALAPPDATA
  return base&&path.isAbsolute(base)?path.normalize(base):path.join(profile,'AppData','Local')
}
const defaultHome=path.join(localData(),'SG Harness Data')
const marker='.harness-storage-v1.json'
const hash=s=>createHash('sha256').update(s).digest('hex')
function privateFolder(dir){
  fs.mkdirSync(dir)
  if(process.platform==='win32'){
    const run=(exe,args)=>execFileSync(path.join(process.env.SystemRoot,'System32',exe),args,{windowsHide:true,encoding:'utf8'})
    const sid=run('whoami.exe',['/user','/fo','csv','/nh']).match(/S-1-[0-9-]+/i)?.[0]
    if(!sid)throw Error('无法确认 Windows 数据目录所属用户')
    run('icacls.exe',[dir,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F','*S-1-5-18:(OI)(CI)F'])
  }
}
function digest(file){
  const h=createHash('sha256'),buf=Buffer.alloc(1024*512),fd=fs.openSync(file,'r')
  try{let n;while((n=fs.readSync(fd,buf,0,buf.length,null)))h.update(buf.subarray(0,n))}
  finally{fs.closeSync(fd)}
  return h.digest('hex')
}
// Copy persistent data to a fresh sibling. Never merge two accounts or follow a junction.
function prepare(old,dest=defaultHome,move=null,instanceRoot=null){
  if(fs.existsSync(dest)){
    if(move)throw Error("目标目录已存在")
    if(fs.lstatSync(dest).isSymbolicLink()||!fs.existsSync(path.join(dest,marker)))throw Error('目标位置已有其他数据，已停止以免覆盖。')
    const meta=JSON.parse(fs.readFileSync(path.join(dest,marker),'utf8'))
    if(meta.origin!==path.resolve(old))throw Error('数据目录属于另一位 Windows 用户。')
    return meta
  }
  // Chromium holds this file without write sharing for the lifetime of the
  // legacy app. A readable lockfile alone does not imply a consistent snapshot.
  const lock=path.join(old,'lockfile')
  // requestSingleInstanceLock creates this very file on first launch. Only
  // its confirmed owner can skip probing it; all other sources still get checked.
  if(process.platform==='win32'&&instanceRoot!==old&&fs.existsSync(lock)){
    try{fs.closeSync(fs.openSync(lock,'r+'))}
    catch{throw Error('旧版 Harness 正在使用数据，请保存草稿并正常退出旧窗口后重试。')}
  }
  const parent=path.dirname(dest)
  fs.mkdirSync(parent,{recursive:true})
  const stage=dest+'.migrating-'+randomUUID()
  privateFolder(stage)
  const meta={origin:path.resolve(old),files:0,bytes:0,created:new Date().toISOString()}
  const ignore=new Set(['Cache','Code Cache','GPUCache','DawnGraphiteCache','DawnWebGPUCache','Crashpad','lockfile','SingletonLock','SingletonCookie','SingletonSocket','DevToolsActivePort'])
  const boards=[]
  function copy(src,rel){
    const info=fs.lstatSync(src),out=path.join(stage,rel)
    if(info.isSymbolicLink())throw Error('迁移遇到链接，请先核对 '+rel)
    if(info.isDirectory()){
      fs.mkdirSync(out)
      // Board names are derived from absolute workspace paths.
      const m=/^(?:(profiles[\\/][^\\/]+)[\\/])?projects(?:[\\/]|$)/.exec(rel)
      if(m && fs.existsSync(path.join(old,m[1]||'','boards'))){
        const file=path.join('boards',hash(path.resolve(src))+'.json')
        const before=path.join(m[1]||'',file)
        if(fs.existsSync(path.join(old,before)))boards.push([before,path.join(m[1]||'','boards',hash(path.join(dest,rel))+'.json')])
      }
      for(const name of fs.readdirSync(src))copy(path.join(src,name),path.join(rel,name))
    }else if(info.isFile()){
      fs.copyFileSync(src,out,fs.constants.COPYFILE_EXCL)
      if(digest(src)!==digest(out))throw Error('复制校验失败 '+rel)
      meta.files++;meta.bytes+=info.size
    }else throw Error('无法安全迁移 '+rel)
  }
  if(fs.existsSync(old)){
    for(const name of fs.readdirSync(old))if(!ignore.has(name)&&!(move&&name===marker))copy(path.join(old,name),name)
  }
  for(const [before,after] of boards)fs.copyFileSync(path.join(stage,before),path.join(stage,after),fs.constants.COPYFILE_EXCL)
  if(move){
    meta.origin=move.meta.origin
    meta.previous=[...(move.meta.previous||[]),old]
    const keys=JSON.parse(execFileSync(move.python,['-B',path.join(__dirname,'..','migration_ids.py'),old,stage],
      {windowsHide:true,encoding:'utf8',maxBuffer:64*1024*1024}))
    meta.keys={...keys}
    for(const [from,to] of Object.entries(move.meta.keys||{}))if(keys[to])meta.keys[from]=keys[to]
  }
  fs.writeFileSync(path.join(stage,marker),JSON.stringify(meta),{flag:'wx'})
  fs.renameSync(stage,dest)
  return meta
}
function remap(value,old,dest,id){
  if(!value)return value
  const tail=id==='owner'?'projects':path.join('profiles',id,'projects')
  const base=path.resolve(old,tail)
  const rows=JSON.parse(value)
  let changed=false
  function remapPath(folder){
    if(typeof folder!=='string'||!path.isAbsolute(folder))return folder
    const suffix=path.relative(base,folder)
    if(path.isAbsolute(suffix)||suffix==='..'||suffix.startsWith('..'+path.sep))return folder
    changed=true
    return path.resolve(dest,tail,suffix)
  }
  for(const row of rows){
    if(row?.sidebar)for(const key of ['projects','collapsed','projectOrder']){
      if(Array.isArray(row.sidebar[key]))row.sidebar[key]=row.sidebar[key].map(remapPath)
    }
    const field=row?.defaultWorkspace?'defaultWorkspace':'workspace'
    if(typeof row?.[field]==='string')row[field]=remapPath(row[field])
  }
  return changed?JSON.stringify(rows):value
}
module.exports={marker,localData,defaultHome,prepare,remap}
