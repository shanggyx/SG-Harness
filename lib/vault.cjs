'use strict'
const path=require('node:path')
const {DatabaseSync}=require('node:sqlite')
const {randomUUID}=require('node:crypto')
const {subkey,seal,open}=require('./crypto.cjs')
function vaultPath(root,file){
  if(!/^[a-f0-9-]{36}\.sqlite$/.test(file))throw Error('账户存储路径异常')
  return path.join(root,file)
}
async function migrate(root,id,master){
  const file=randomUUID()+'.sqlite'
  const db=new DatabaseSync(vaultPath(root,file))
  try{
    db.exec('CREATE TABLE marker(value BLOB); CREATE TABLE history(name TEXT PRIMARY KEY,value BLOB)')
    db.prepare('INSERT INTO marker VALUES(?)').run(seal(subkey(master,'rows'),Buffer.from('Harness'),'check'))
  }finally{db.close()}
  return file
}
// A session index and its changed display pages commit together. The journal
// remains independent and is never removed when an entry leaves the recent list.
function history(account,{name,value,pages,branch,removeId}){
  if(removeId!==undefined && (branch||name!=='sessions'||!Array.isArray(pages)||typeof removeId!=='string'||!/^[a-f0-9-]{36}$/.test(removeId)))throw Error('删除请求无效')
  if(!['runs','sessions','lastView','preferences'].includes(name)&&!/^(?:dialog|display)-[a-f0-9-]{36}$/.test(name))throw Error('历史类型无效')
  const key=subkey(account.master,'history'),db=new DatabaseSync(account.file())
  try{
    if(value===undefined){
      const row=db.prepare('SELECT value FROM history WHERE name=?').get(name)
      return row?open(key,row.value,name).toString('utf8'):null
    }
    if(typeof value!=='string'||value.length>16000000||!Array.isArray(JSON.parse(value)))throw Error('记录过大或格式有误')
    const write=db.prepare('INSERT OR REPLACE INTO history VALUES(?,?)')
    if(pages!==undefined){
      if(name!=='sessions'||!Array.isArray(pages))throw Error('会话索引格式错误')
      const rows=JSON.parse(value),keep=new Set()
      for(const row of rows){
        if(!/^[a-f0-9-]{36}$/.test(row.id)||!row.paged||keep.has(row.id))throw Error('会话编号无效')
        keep.add(row.id)
      }
      db.exec('BEGIN IMMEDIATE')
      try{
        if(removeId){
          const read=k=>{
            const record=db.prepare('SELECT value FROM history WHERE name=?').get(k)
            return record?JSON.parse(open(key,record.value,k).toString('utf8')):[]
          }
          const previous=read('sessions')
          if(keep.has(removeId)||!previous.some(r=>r.id===removeId)||previous.length!==keep.size+1||
              previous.some(r=>r.id!==removeId&&!keep.has(r.id)))throw Error('会话列表已变化，请刷新后重试')
          const erase=db.prepare('DELETE FROM history WHERE name=?')
          erase.run('dialog-'+removeId)
          if(read('lastView')[0]?.id===removeId)erase.run('lastView')
        }
        if(branch){
          const {id,journal}=branch
          if(!keep.has(id)||rows[0]?.id!==id||typeof journal!=='string'||journal.length>16000000||
              !Array.isArray(JSON.parse(journal)?.[0]?.entries))throw Error('分支存档无效')
          const keyName='dialog-'+id
          db.prepare('INSERT INTO history VALUES(?,?)').run(keyName,seal(key,Buffer.from(journal),keyName))
        }
        const old=db.prepare("SELECT name FROM history WHERE name LIKE 'display-%'").all()
        const available=new Set(old.map(r=>r.name.slice(8)))
        for(const {id,items} of pages){
          if(!keep.has(id)||typeof items!=='string'||items.length>340000||!Array.isArray(JSON.parse(items)))throw Error('会话显示缓存格式错误')
          write.run('display-'+id,seal(key,Buffer.from(items),'display-'+id))
          available.add(id)
        }
        for(const id of keep)if(!available.has(id))throw Error('会话显示缓存缺失')
        for(const {name:page} of old)if(!keep.has(page.slice(8)))db.prepare('DELETE FROM history WHERE name=?').run(page)
        write.run(name,seal(key,Buffer.from(value),name))
        db.exec('COMMIT')
      }catch(e){db.exec('ROLLBACK');throw e}
    }else write.run(name,seal(key,Buffer.from(value),name))
    return true
  }finally{db.close();key.fill(0)}
}
module.exports={vaultPath,migrate,history,retire(){/* No legacy Daylog database in Harness. */}}
