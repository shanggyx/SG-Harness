'use strict'
// Change one literal reference, never a media file. No commands or model outputs.
const fs=require('node:fs/promises'),path=require('node:path')
const {randomUUID,createHash,createHmac}=require('node:crypto')
const {localFile}=require('./folders.cjs')
const {configFile}=require('./inspect.cjs')
const {subkey,seal,open}=require('./crypto.cjs')
const hash=b=>createHash('sha256').update(b).digest('hex')
const supported=p=>/\.(?:json|ini|cfg|conf|properties)$/i.test(p)&&configFile(path.basename(p))
const same=(a,b)=>path.normalize(a).toLowerCase()===path.normalize(b).toLowerCase()
const safeRef=p=>typeof p==='string'&&p.length<1024&&!/[\x00-\x1f"'<>|*?]|^[\\/]{2}|:\/\/|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p)&&
  !p.slice(2).includes(':')&&/\.(png|jpg|jpeg|gif|bmp|webp|svg|avif|ico|mov|mp4|mkv|webm|avi|mp3|wav|ogg|flac|m4a|srt|ass|vtt|ttf|otf|woff2?|onnx|pdf|csv|txt)$/i.test(p)
function proof(master,row){
  const key=subkey(master,'config-reference')
  try{return createHmac('sha256',key).update(JSON.stringify([row.path,row.digest,row.reference,row.detail])).digest('hex')}
  finally{key.fill(0)}
}
function attest(master,result){
  if(!result.singleFile&&!result.partial&&!result.savedOnly)for(const row of result.rows||[]){
    if(row.digest&&supported(row.path)&&safeRef(row.reference)&&!row.status?.includes('未授权'))row.proof=proof(master,row)
  }
  return result
}
async function read(file,roots){
  if(!supported(file)||path.resolve(file)!==file||await localFile(file,roots)!==file)throw Error('仅支持本机普通配置文件，请重新核对路径')
  const handle=await fs.open(file,'r')
  try{
    const stat=await handle.stat()
    if(stat.nlink!==1||stat.size>4194304||!stat.isFile())throw Error('文件过大或为链接，已停止')
    return {data:await handle.readFile(),mode:stat.mode}
  }finally{await handle.close()}
}
// Preserve bytes outside the single value, including indentation, BOM, EOL and large integers.
function change(data,file,ref,to){
  if(!safeRef(ref)||to!==''&&!safeRef(to))throw Error('只允许清空或替换受支持的文件引用')
  const encoding=data[0]===255&&data[1]===254?'utf16le':'utf8'
  const raw=data.toString(encoding)
  if(raw.includes('\0')||!Buffer.from(raw,encoding).equals(data))throw Error('无法无损保留原编码')
  const text=raw.replace(/^\uFEFF/,'')
  const edits=[]
  const json=/\.json$/i.test(file)
  if(json){
    JSON.parse(text)
    for(const m of text.matchAll(/"(?:[^"\\]|\\.)*"/g)){
      const val=JSON.parse(m[0])
      if(!same(val,ref))continue
      if(/^\s*:/.test(text.slice(m.index+m[0].length)))throw Error('检测到同名配置键，未修改')
      edits.push([m.index,m[0].length,JSON.stringify(to)])
    }
  }else{
    for(const m of text.matchAll(/^([ \t]*[\w.-]+[ \t]*=[ \t]*)(["']?)([^"'\r\n#;]+?)\2([ \t]*(?:[#;][^\r\n]*)?)$/gm)){
      if(!same(m[3],ref))continue
      if(/[;#]/.test(to)||/\\$/.test(m[3]))throw Error('配置值存在歧义，未修改')
      edits.push([m.index+m[1].length+m[2].length,m[3].length,to.replaceAll('\\','/')])
    }
  }
  if(edits.length!==1)throw Error('未找到唯一可安全修改的引用，请在应用中手动核对')
  const [at,n,value]=edits[0]
  const after=text.slice(0,at)+value+text.slice(at+n)
  if(json)JSON.parse(after)
  return Buffer.from(raw.slice(0,raw.length-text.length)+after,encoding)
}
function backups(account){
  const {DatabaseSync}=require('node:sqlite')
  const use=(id,record)=>{
    if(!/^[a-f0-9-]{36}$/.test(id))throw Error('备份编号无效')
    const db=new DatabaseSync(account.file()),key=subkey(account.master,'config-backups')
    try{
      db.exec('CREATE TABLE IF NOT EXISTS config_backups(id TEXT PRIMARY KEY, value BLOB NOT NULL)')
      if(record){
        const bytes=Buffer.from(JSON.stringify({...record,data:record.data.toString('base64')}))
        db.prepare('INSERT INTO config_backups VALUES(?,?)').run(id,seal(key,bytes,id))
      }
      const row=db.prepare('SELECT value FROM config_backups WHERE id=?').get(id)
      if(!row)throw Error('当前账户没有这份备份')
      const saved=JSON.parse(open(key,row.value,id))
      saved.data=Buffer.from(saved.data,'base64')
      if(record&&!saved.data.equals(record.data))throw Error('备份验证失败')
      return saved
    }finally{db.close();key.fill(0)}
  }
  return {save:use,load:id=>use(id)}
}
async function replace(file,expected,bytes,mode,roots){
  const tmp=path.join(path.dirname(file),'.sg-'+randomUUID()+'.tmp')
  const handle=await fs.open(tmp,'wx',mode&0o777)
  try{
    try{await handle.writeFile(bytes);await handle.sync()}finally{await handle.close()}
    if(!(await fs.readFile(tmp)).equals(bytes))throw Error('临时文件校验失败')
    if(!(await read(file,roots)).data.equals(expected))throw Error('确认期间配置已变化，未覆盖')
    await fs.rename(tmp,file)
  }finally{await fs.unlink(tmp).catch(()=>{})}
}
const pending=new Set()
async function edit(data,{account,roots,confirm,pick,store=backups(account)}){
  const undo=data.mode==='undo'
  if(!['clear','replace','undo'].includes(data.mode)||data.permission!=='default'&&data.permission!=='full')throw Error('当前权限不允许修改配置')
  const record=undo?store.load(data.id):data.row
  if(!record||!undo&&(!record.proof||record.proof!==proof(account.master,record)||!safeRef(record.reference)))throw Error('引用未核实，请重新检查')
  const file=record.path,lock=file.toLowerCase()
  if(pending.has(lock))throw Error('正在处理该配置')
  pending.add(lock)
  try{
    const {data:before,mode}=await read(file,roots)
    if(hash(before)!==record.digest)throw Error('配置已变化，为避免覆盖其他修改，请重新检查')
    const target=data.mode==='replace'?await pick():null
    if(data.mode==='replace'){
      if(!target)return {cancelled:true}
      if(!safeRef(target)||!path.isAbsolute(target)||!await localFile(target,roots)||path.extname(target).toLowerCase()!==path.extname(record.reference).toLowerCase())throw Error('请选择相同扩展名的本机文件')
    }
    const after=undo?record.data:change(before,file,record.reference,target||'')
    if(after.equals(before))throw Error('引用没有变化')
    const detail=[file,record.detail,undo?'恢复修改前的完整配置。':'原引用 · '+record.reference,
      !undo&&(target?'改为 · '+target:'清空此路径，保留来源与原文件。'),
      '请先关闭相关应用，防止退出时覆盖改动。确认后将加密备份当前配置，再写入并校验。'].filter(Boolean).join('\n')
    if(!await confirm(detail,undo))return {cancelled:true}
    if(!(await read(file,roots)).data.equals(before))throw Error('确认期间配置已变化，未覆盖')
    const id=randomUUID()
    store.save(id,{path:file,detail:record.detail,data:before,digest:hash(after)})
    await replace(file,before,after,mode,roots)
    const verified=await read(file,roots).then(v=>v.data.equals(after),()=>false)
    return {id,path:file,verified,message:verified?(undo?'已恢复并校验配置':target?'已替换并校验引用':'已清空并校验引用'):'写入后校验异常，请核对配置',
      hint:[file,record.detail,verified?'修改前的配置已加密备份。请重新打开应用确认效果。':'已保留备份，配置如有其他变更将阻止覆盖。'].join('\n')}
  }finally{pending.delete(lock)}
}
module.exports={edit,attest,change,backups}
