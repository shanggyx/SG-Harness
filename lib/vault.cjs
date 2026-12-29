'use strict'
const path=require('node:path')
const {DatabaseSync}=require('node:sqlite')
const {randomUUID,createHash}=require('node:crypto')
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
function history(account,data){
  const file=account.file(),key=subkey(account.master,'history')
  try{return historyWithKey(file,key,data)}
  finally{key.fill(0)}
}
// Keep only a pointer per project. The input body stays in its own encrypted
// page, so opening the account never needs to load every unsent message.
function sameFolder(a,b){
  return a.projectKey===b.projectKey&&path.relative(a.workspace,b.workspace)===''
}
function migrateInputs(db,key,value,read,save){
  const rows=JSON.parse(value)
  if(!rows.some(r=>r?.draftOnly))return value
  const inputs=read('projectInputs'),keep=[],candidates=[]
  // Old releases only updated the page on later keystrokes. REPLACE gives
  // that page a fresh rowid even if the session index has not moved.
  const page=db.prepare('SELECT rowid,value FROM history WHERE name=?')
  for(const row of rows){
    if(!row.draftOnly){keep.push(row);continue}
    delete row.draftOnly
    if(!row.workspace||row.waiting?.length||row.items?.length||read('display-'+row.id).length){
      keep.push(row)
      continue
    }
    const name='draft-'+row.id,record=page.get(name)
    if(!record)continue
    const d=JSON.parse(open(key,record.value,name).toString('utf8'))[0]
    if((d?.text||d?.assets?.length)&&d.projectKey===row.projectKey)
      candidates.push({row,order:record.rowid})
  }
  for(const {row} of candidates.sort((a,b)=>b.order-a.order)){
    const {id,workspace,projectKey}=row
    if(!inputs.some(x=>sameFolder(x,row)))inputs.push({id,workspace,projectKey})
  }
  // Older unselected pages stay sealed. No previous text is deleted by the
  // upgrade. Only scheduled jobs and conversations remain in the chat index.
  const next=JSON.stringify(keep)
  db.exec('BEGIN IMMEDIATE')
  try{
    save('projectInputs',JSON.stringify(inputs))
    save('sessions',next)
    db.exec('COMMIT')
  }catch(e){db.exec('ROLLBACK');throw e}
  return next
}
function historyWithKey(file,key,{name,value,pages,branch,removeId,variant,project,returnInput}){
  const uuid=x=>typeof x==='string'&&/^[a-f0-9-]{36}$/.test(x)
  if(variant&&(removeId||branch||!Array.isArray(pages)||!uuid(variant.id)||!uuid(variant.save)))throw Error('版本请求无效')
  const remove=Array.isArray(removeId)?removeId:removeId===undefined?[]:[removeId]
  if(removeId!==undefined&&(branch||name!=='sessions'||!Array.isArray(pages)||!remove.length||!remove.every(uuid)||new Set(remove).size!==remove.length))throw Error('删除请求无效')
  if(returnInput&&(!uuid(removeId)||returnInput!==true))throw Error('取消任务请求无效')
  if(project!==undefined&&(!/^draft-[a-f0-9-]{36}$/.test(name)||!project||
      typeof project.workspace!=='string'||!project.workspace||typeof project.projectKey!=='string'||
      value===undefined||pages||branch||variant||removeId))throw Error('项目输入请求无效')
  if(!['runs','sessions','lastView','preferences','projectInputs'].includes(name)&&!/^(?:dialog|display|draft)-[a-f0-9-]{36}$/.test(name)&&
     !/^version-[a-f0-9-]{36}-[a-f0-9-]{36}$/.test(name))throw Error('历史类型无效')
  const db=new DatabaseSync(file)
  try{
    // The engine may briefly write the same account file during a turn.
    // Wait in the history worker before reporting a failed save.
    db.exec('PRAGMA busy_timeout=3000')
    const select=db.prepare('SELECT value FROM history WHERE name=?')
    function readText(k){
      const row=select.get(k)
      return row?open(key,row.value,k).toString('utf8'):null
    }
    const read=k=>JSON.parse(readText(k)||'[]')
    const write=db.prepare('INSERT OR REPLACE INTO history VALUES(?,?)')
    const save=(k,text)=>write.run(k,seal(key,Buffer.from(text),k))
    if(value===undefined){
      const text=readText(name)
      return name==='sessions'&&text?.includes('"draftOnly"')?migrateInputs(db,key,text,read,save):text
    }
    if(typeof value!=='string'||value.length>16000000||!Array.isArray(JSON.parse(value)))throw Error('记录过大或格式有误')
    if(project){
      const id=name.slice(6),{workspace,projectKey}=project
      const entry=JSON.parse(value)
      if(entry.length>1||entry.length&&entry[0]?.projectKey!==projectKey)throw Error('项目输入与目录不匹配')
      db.exec('BEGIN IMMEDIATE')
      try{
        const inputs=read('projectInputs')
        const prior=inputs.find(x=>sameFolder(x,project))
        if(entry.length){
          if(prior?.id!==id){
            if(inputs.some(x=>x.id===id)||read('sessions').some(x=>x.id===id))throw Error('项目输入编号已被占用')
            save('projectInputs',JSON.stringify([{id,workspace,projectKey},...inputs.filter(x=>x!==prior)]))
          }
          save(name,value)
        }else if(prior?.id===id){
          save('projectInputs',JSON.stringify(inputs.filter(x=>x!==prior)))
          db.prepare('DELETE FROM history WHERE name=?').run(name)
        }
        db.exec('COMMIT')
      }catch(e){db.exec('ROLLBACK');throw e}
      return true
    }
    if(pages!==undefined){
      if(name!=='sessions'||!Array.isArray(pages))throw Error('会话索引格式错误')
      const rows=JSON.parse(value),keep=new Set()
      for(const row of rows){
        if(!/^[a-f0-9-]{36}$/.test(row.id)||!row.paged||keep.has(row.id))throw Error('会话编号无效')
        keep.add(row.id)
      }
      const titles=new Set()
      for(const row of rows){
        if(!row.title)throw Error('会话名称为空')
        const normalized=row.title.normalize('NFKC').trim().toLowerCase()
        if(titles.has(normalized))throw Error('会话名称重复')
        titles.add(normalized)
        const hash=createHash('sha256').update(row.id+'\n'+row.title).digest('hex').slice(0,24)
        row.nameHash='sg-'+hash.match(/.{8}/g).join('-')
      }
      value=JSON.stringify(rows)
      db.exec('BEGIN IMMEDIATE')
      try{
        // The first sent message (or scheduled task) consumes the input in
        // the same transaction. Failed session writes leave it recoverable.
        const inputs=read('projectInputs'),deleting=new Set(remove)
        const retained=inputs.filter(x=>!keep.has(x.id)&&!deleting.has(x.id))
        if(retained.length!==inputs.length){
          save('projectInputs',JSON.stringify(retained))
          for(const {id} of inputs)if(keep.has(id))db.prepare('DELETE FROM history WHERE name=?').run('draft-'+id)
        }
        if(removeId){
          const previous=read('sessions')
          const removedInputs=inputs.filter(x=>deleting.has(x.id)).length
          if(remove.some(id=>keep.has(id))||previous.length+removedInputs!==keep.size+deleting.size||
              previous.some(r=>!deleting.has(r.id)&&!keep.has(r.id)))throw Error('会话列表已变化，请刷新后重试')
          const erase=db.prepare('DELETE FROM history WHERE name=?')
          const versions=db.prepare('DELETE FROM history WHERE name GLOB ?')
          for(const id of remove){
            erase.run('dialog-'+id)
            if(returnInput){
              // Cancelling a never-started task must not discard the new text
              // typed after scheduling. Keep its page in this transaction.
              const owner=previous.find(x=>x.id===id),d=read('draft-'+id)[0]
              if(!owner?.waiting?.length||!owner.workspace||read('display-'+id).length||
                !d||d.projectKey!==owner.projectKey||!(d.text||d.assets?.length))throw Error('任务与项目输入不匹配')
              const {workspace,projectKey}=owner
              save('projectInputs',JSON.stringify([{id,workspace,projectKey},...retained.filter(x=>!sameFolder(x,owner))]))
            }else erase.run('draft-'+id)
            versions.run('version-'+id+'-*')
          }
          if(deleting.has(read('lastView')[0]?.id))erase.run('lastView')
        }
        if(variant){
          const {id,save,take,snapshot,journal,draft}=variant
          if(!keep.has(id)||!pages.some(p=>p.id===id))throw Error('会话版本不存在')
          const prefix='version-'+id+'-'
          if(take&&(!uuid(take)||save===take||!db.prepare('DELETE FROM history WHERE name=?').run(prefix+take).changes))throw Error('历史版本不存在')
          for(const [k,v] of [[prefix+save,snapshot],['dialog-'+id,journal],['draft-'+id,draft]]){
            if(typeof v!=='string'||v.length>20000000||!Array.isArray(JSON.parse(v)))throw Error('会话版本过大或格式无效')
            write.run(k,seal(key,Buffer.from(v),k))
          }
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
  }finally{db.close()}
}
module.exports={vaultPath,migrate,history,historyWithKey,retire(){/* No legacy Daylog database in Harness. */}}
