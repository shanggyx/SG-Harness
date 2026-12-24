'use strict'
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {prepare,remap}=require('../lib/storage.cjs')
const root=fs.mkdtempSync(path.join(os.tmpdir(),'harness-storage-'))
const old=path.join(root,'old'),dest=path.join(root,'new')
const filename=ws=>createHash('sha256').update(ws).digest('hex')+'.json'
try{
  const project=path.join('projects','草稿')
  for(const sub of ['','profiles/demo']){
    const ws=path.join(old,sub,project)
    fs.mkdirSync(ws,{recursive:true})
    fs.writeFileSync(path.join(ws,'draft.txt'),'保留原内容')
    fs.mkdirSync(path.join(old,sub,'boards'))
    fs.writeFileSync(path.join(old,sub,'boards',filename(ws)),JSON.stringify({steps:2}))
  }
  fs.mkdirSync(path.join(old,'Cache'))
  fs.writeFileSync(path.join(old,'Cache','ignored'),'cache')
  fs.mkdirSync(path.join(old,'identity'))
  fs.writeFileSync(path.join(old,'identity','vault.sqlite'),'mock vault')
  const info=prepare(old,dest)
  assert.equal(info.files,5)
  assert(!fs.existsSync(path.join(dest,'Cache')))
  assert.equal(fs.readFileSync(path.join(dest,'identity/vault.sqlite'),'utf8'),'mock vault')
  for(const [sub,user] of [['','owner'],['profiles/demo','demo']]){
    const from=path.join(old,sub,project),to=path.join(dest,sub,project)
    const source=JSON.stringify([{workspace:from},{workspace:old},{workspace:from+'-x'},{workspace:root}])
    const result=JSON.parse(remap(source,old,dest,user))
    assert.equal(result[0].workspace,to)
    assert.equal(result[1].workspace,old)
    assert.equal(result[3].workspace,root)
    assert(fs.existsSync(path.join(dest,sub,'boards',filename(to))))
    assert(fs.existsSync(path.join(from,'draft.txt')))
    fs.writeFileSync(path.join(to,'draft.txt'),'new')
    prepare(old,dest)
    assert.equal(fs.readFileSync(path.join(to,'draft.txt'),'utf8'),'new')
  }
  assert.throws(()=>prepare(root,dest))
  assert.throws(()=>prepare(old,root))
  console.log('Storage migration, paths, isolation and restart PASS')
}finally{fs.rmSync(root,{recursive:true,force:true})}
