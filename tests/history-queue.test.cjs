'use strict'
const {test}=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')
const {history,migrate}=require('../lib/vault.cjs')
const {historyQueue}=require('../lib/history-queue.cjs')
const {DatabaseSync}=require('node:sqlite')
const draft='draft-'+crypto.randomUUID()
async function fixture(t){
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'sg-history-'))
  const q=historyQueue()
  async function create(){
    const master=crypto.randomBytes(32),id=crypto.randomUUID()
    const file=await migrate(dir,id,master)
    return {generation:1,user:{id},master,file:()=>path.join(dir,file)}
  }
  const a=await create(),b=await create()
  t.after(async()=>{
    await q.close()
    for(const acct of [a,b]){
      acct.master.fill(0)
      fs.unlinkSync(acct.file())
    }
    fs.rmdirSync(dir)
  })
  return {q,a,b}
}
test('queued edits are readable immediately in order and cannot reappear after clearing',async t=>{
  const {q,a}=await fixture(t)
  const writes=Array.from({length:90},(_,i)=>q.request(a,{name:draft,value:JSON.stringify([{text:'内容'+i}])}))
  assert(q.busy)
  assert.equal(new Set(writes).size,1)
  const read=q.request(a,{name:draft})
  const clear=q.request(a,{name:draft,value:'[]'})
  assert.equal(await read,JSON.stringify([{text:'内容89'}]))
  await Promise.all([...writes,clear])
  await q.drain()
  assert.equal(history(a,{name:draft}),'[]')
  assert(!q.busy)
})
test('normal close saves the last edit into the encrypted account vault, not a second account',async t=>{
  const {q,a,b}=await fixture(t)
  const text='["不应写出明文的对话草稿"]'
  q.request(a,{name:draft,value:text})
  q.request(b,{name:draft,value:'[2]'})
  await q.drain()
  assert.equal(history(a,{name:draft}),text)
  assert.equal(history(b,{name:draft}),'[2]')
  assert(!fs.readFileSync(a.file()).includes(Buffer.from(text)))
})
test('a failed operation is visible and later valid history still works',async t=>{
  const {q,a}=await fixture(t)
  const bad=q.request(a,{name:draft,value:'{}'})
  const draining=q.drain()
  await Promise.all([assert.rejects(bad,/格式/),assert.rejects(draining,/格式/)])
  assert.equal(await q.request(a,{name:'runs',value:'[42]'}),true)
  assert.equal(await q.request(a,{name:'runs'}),'[42]')
})
test('a remapped read cannot overwrite a later write',async t=>{
  const {q,a}=await fixture(t)
  history(a,{name:draft,value:'[0]'})
  const read=q.request(a,{name:draft},()=> '[1]')
  const newer=q.request(a,{name:draft,value:'[2]'})
  await q.drain()
  assert.equal(await read,'[1]')
  assert.equal(await newer,true)
  assert.equal(history(a,{name:draft}),'[2]')
})
test('a burst produces one INSERT for a single draft',async t=>{
  const {q,a}=await fixture(t)
  const db=new DatabaseSync(a.file())
  db.exec('CREATE TABLE trace(n INTEGER); CREATE TRIGGER countD AFTER INSERT ON history BEGIN INSERT INTO trace VALUES(1); END;')
  try{
    for(let i=0;i<120;i++)q.request(a,{name:draft,value:'['+i+']'})
    await q.drain()
    assert.equal(db.prepare('SELECT count(*) n FROM trace').get().n,1)
  }finally{db.close()}
})
