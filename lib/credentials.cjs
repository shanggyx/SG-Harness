'use strict'
// Only the authenticated main process reads this record. Keep it out of history IPC.
const {DatabaseSync}=require('node:sqlite')
const {subkey,open,seal}=require('./crypto.cjs')
function access(account,change){
  const db=new DatabaseSync(account.file())
  const key=subkey(account.master,'model-connections')
  const name='model-connections-v1'
  try{
    const row=db.prepare('SELECT value FROM history WHERE name=?').get(name)
    const records=row?JSON.parse(open(key,row.value,name).toString('utf8')):[]
    if(change){
      change(records)
      db.prepare('INSERT OR REPLACE INTO history VALUES(?,?)').run(name,seal(key,Buffer.from(JSON.stringify(records)),name))
    }
    return records
  }finally{key.fill(0);db.close()}
}
function endpoint(raw){
  if(typeof raw!=='string'||/[\\\x00-\x20]/.test(raw))throw Error('无效服务地址')
  const u=new URL(raw)
  if(u.username||u.password||u.search||u.hash||!(u.protocol==='https:'||u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)))throw Error('请使用 HTTPS 或本地服务地址，不含凭据和查询参数')
  return raw.replace(/\/+$/,'')
}
function put(account,{provider,url,model,key},routerId=''){
  if(!['api','local'].includes(provider)||typeof key!=='string'||key.length>4096||!model?.trim())throw Error('请检查模型 ID 和密钥')
  if(!routerId)url=endpoint(url)
  access(account,rows=>{
    for(let i=rows.length-1;i>=0;i--){
      const r=rows[i]
      if(routerId?r.routerId===routerId:!r.routerId&&r.provider===provider&&r.url===url)rows.splice(i,1)
    }
    if(key.trim())rows.unshift({provider,url,model,key:key.trim(),routerId})
  })
}
const remove=(account,id)=>access(account,rows=>{
  const i=rows.findIndex(r=>r.routerId===id)
  if(id&&i>=0)rows.splice(i,1)
})
function lookup(account,{url,provider}){
  if(!url)return ''
  return access(account).find(r=>!r.routerId&&r.provider===provider&&r.url===endpoint(url))?.key||''
}
function list(account){
  return access(account).filter(r=>!r.routerId).map(({provider,url,model})=>({provider,url,model}))
}
module.exports={put,remove,lookup,list,router:account=>access(account).filter(r=>r.routerId)}
