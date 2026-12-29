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

const projectA={workspace:path.resolve('A','shared'),projectKey:'4:101'}
const projectB={workspace:path.resolve('B','shared'),projectKey:'4:202'}
const input=(id,project,text,assets=[])=>({name:'draft-'+id,project,value:
  JSON.stringify(text||assets.length?[{projectKey:project.projectKey,text,assets,md:true}]:[])})
const index=a=>JSON.parse(history(a,{name:'projectInputs'})||'[]')
const session=(id,project,extra={})=>({id,...project,paged:true,title:'记录 '+id,...extra})
const store=(rows,items='[]')=>({name:'sessions',value:JSON.stringify(rows),pages:rows.map(({id})=>({id,items}))})

test('one encrypted input per project, isolated from other projects and accounts, including attachments',async t=>{
  const {a,b,q}=await fixture(t)
  const first=crypto.randomUUID(),second=crypto.randomUUID(),replacement=crypto.randomUUID()
  const writes=Array.from({length:80},(_,i)=>q.request(a,input(first,projectA,'私密的项目输入'+i)))
  assert.equal(new Set(writes).size,1)
  const attached=input(second,projectB,'',[{id:crypto.randomUUID(),name:'样本.png'}])
  await q.request(a,attached)
  await q.drain()
  assert.equal(history(a,{name:'sessions'}),null)
  assert.equal(history(a,{name:'draft-'+first}),input(first,projectA,'私密的项目输入79').value)
  assert.equal(history(a,{name:attached.name}),attached.value)
  assert.equal(index(a).length,2)
  assert.deepEqual(index(b),[])
  assert(!fs.readFileSync(a.file()).includes(Buffer.from('私密的项目输入')))
  assert(!fs.readFileSync(a.file()).includes(Buffer.from(projectA.workspace)))
  await q.request(a,input(replacement,projectA,'新的内容'))
  assert.equal(index(a).length,2)
  await q.request(a,input(first,projectA,'')) // stale clear
  assert.deepEqual(new Set(index(a).map(x=>x.id)),new Set([replacement,second]))
  await q.request(a,input(replacement,projectA,''))
  assert.deepEqual(index(a),[{id:second,...projectB}])
  assert.equal(history(a,{name:'draft-'+replacement}),null)
  await q.request(a,{...store([]),removeId:[second]})
  assert.deepEqual(index(a),[])
  assert.equal(history(a,{name:attached.name}),null)
})
test('transient engine writer lock does not lose the final edit or subsequent history reads',async t=>{
  const {a,q}=await fixture(t)
  const id=crypto.randomUUID()
  await q.request(a,input(id,projectA,'旧内容'))
  const writer=new DatabaseSync(a.file())
  writer.exec('BEGIN IMMEDIATE')
  try{
    const edit=input(id,projectA,'最后一笔')
    const result=Promise.all([q.request(a,edit),q.request(a,{name:edit.name})])
    let released=false
    const unlock=setTimeout(()=>{writer.exec('COMMIT');released=true},180)
    try{
      const [,body]=await result
      assert(released)
      assert.equal(body,edit.value)
      assert.deepEqual(index(a),[{id,...projectA}])
    }finally{clearTimeout(unlock)}
  }finally{writer.close()}
})
test('a failed first send rolls back the input; committing a send consumes only its own page',async t=>{
  const {a,q}=await fixture(t)
  const id=crypto.randomUUID(),other=crypto.randomUUID(),d=input(id,projectA,'保留到发送成功')
  const row=session(id,projectA)
  await q.request(a,input(other,projectB,'另一个项目'))
  const edit=q.request(a,d)
  await assert.rejects(q.request(a,store([row],'{}')),/格式/)
  await edit
  assert.equal(history(a,{name:d.name}),d.value)
  assert.equal(index(a).length,2)
  await q.request(a,store([row],'[{"kind":"user","text":"已发送"}]'))
  assert.equal(history(a,{name:d.name}),null)
  assert.deepEqual(index(a),[{id:other,...projectB}])
  const reply='[{"text":"未发的后续回复"}]'
  await q.request(a,{name:d.name,value:reply})
  await q.request(a,store([row],'[{"kind":"bot"}]'))
  assert.equal(history(a,{name:d.name}),reply)
  await assert.rejects(q.request(a,input(id,projectA,'不能覆盖回复')),/占用/)
  await assert.rejects(q.request(a,{...input(other,projectB,'错误的项目'),project:projectA}),/不匹配/)
  assert.equal(history(a,{name:d.name}),reply)
})
test('v3.8.47 upgrade picks the last edited nonempty page, keeps queued work, replies and older pages intact',async t=>{
  const {a,q}=await fixture(t)
  const [older,newer,empty,other,queued,real]=Array.from({length:6},()=>crypto.randomUUID())
  const rows=[empty,older,other,newer,queued,real].map(id=>session(id,id===other?projectB:projectA,{draftOnly:true}))
  rows[4].waiting=[{when:Date.now()+86400000,text:'明天执行'}]
  const old=store(rows)
  old.pages[5].items='[{"kind":"user","text":"历史消息"}]'
  await q.request(a,old)
  for(const [id,p,text] of [[newer,projectA,'最初版本'],[older,projectA,'旧输入'],[other,projectB,'另一个'],[newer,projectA,'最近编辑'],[empty,projectA,''],[real,projectA,'未发跟进']]){
    await q.request(a,{name:'draft-'+id,value:input(id,p,text).value})
  }
  const restored=await q.request(a,{name:'sessions'})
  assert.deepEqual(JSON.parse(restored).map(x=>x.id),[queued,real])
  assert.equal(JSON.parse(restored)[0].waiting[0].text,'明天执行')
  assert.equal(index(a).length,2)
  assert.equal(index(a).find(x=>x.workspace===projectA.workspace).id,newer)
  assert.equal(index(a).find(x=>x.workspace===projectB.workspace).id,other)
  assert.equal(await q.request(a,{name:'sessions'}),restored)
  assert.equal(history(a,{name:'draft-'+older}),input(older,projectA,'旧输入').value)
  assert.equal(history(a,{name:'draft-'+real}),input(real,projectA,'未发跟进').value)
  await q.request(a,{...store([]),removeId:[queued,real,newer]})
  assert.deepEqual(index(a),[{id:other,...projectB}])
  assert.equal(history(a,{name:'draft-'+newer}),null)
})
test('cancelling an unsent task restores the later edit atomically and rejects unrelated transfers',async t=>{
  const {a,q}=await fixture(t)
  const id=crypto.randomUUID(),row=session(id,projectA,{waiting:[{text:'还未执行'}]})
  await q.request(a,store([row]))
  const cancel={...store([]),removeId:id,returnInput:true}
  await assert.rejects(q.request(a,cancel),/不匹配/)
  assert.equal(JSON.parse(history(a,{name:'sessions'}))[0].waiting.length,1)
  const page=input(id,projectA,'保留我在定时之后写的字')
  const edit=q.request(a,{name:page.name,value:page.value})
  await q.request(a,cancel)
  await edit
  assert.deepEqual(index(a),[{id,...projectA}])
  assert.equal(history(a,{name:page.name}),page.value)
  assert.deepEqual(JSON.parse(history(a,{name:'sessions'})),[])
})
test('relocated project input metadata and its body use the new project identity',()=>{
  const {remapHistory}=require('../lib/location.cjs')
  const origin=path.resolve('before'),home=path.resolve('after')
  const row={workspace:path.join(origin,'projects','delta'),projectKey:'old-id',id:crypto.randomUUID()}
  const meta={origin,keys:{'old-id':'new-id'}}
  const map=(name,data)=>JSON.parse(remapHistory(JSON.stringify([data]),name,'owner',home,meta))[0]
  assert.deepEqual(map('projectInputs',row),{...row,workspace:path.join(home,'projects','delta'),projectKey:'new-id'})
  assert.equal(map('draft-'+row.id,{projectKey:'old-id',text:'hello'}).projectKey,'new-id')
})
