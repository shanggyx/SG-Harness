'use strict'
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const assert=require('node:assert/strict')
const {Accounts}=require('../lib/accounts.cjs')
const {history}=require('../lib/vault.cjs')
const root=fs.mkdtempSync(path.join(os.tmpdir(),'harness-test-'))
// A stand-in for Electron safeStorage only in this test.
const safe={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()}
let clock=Date.now(),verified=false,store
const start=()=>new Accounts(root,safe,()=>clock,async()=>verified)
const call=(op,data={},generation=store.generation)=>store.dispatch(op,data,generation,async(action,d)=>history(store,d),async()=>{})
const credentials={name:'First',password:'Bread-Window-782#',remember:true,days:1}
async function test(){
  store=start()
  await assert.rejects(call('history',{name:'sessions'}),/请先登录/)
  await call('register',credentials)
  const original=store.generation
  const ownerFile=store.file()
  const pageId=require('node:crypto').randomUUID()
  const index=JSON.stringify([{id:pageId,paged:true,title:'private-title'}])
  const paged={name:'sessions',value:index}
  const text='["private-history-body"]'
  await call('history',{...paged,pages:[{id:pageId,items:text}]})
  assert.equal(await call('history',{name:'display-'+pageId}),text)
  assert(!fs.readFileSync(ownerFile).includes('private-history-body'))
  await assert.rejects(call('history',{...paged,pages:[{id:pageId,items:'[]'},{id:'bad',items:'[]'}]}))
  assert.equal(JSON.parse(await call('history',{name:'sessions'}))[0].title,'private-title')
  assert.equal(await call('history',{name:'display-'+pageId}),text)
  const del={name:'sessions',value:'[]',pages:[],removeId:pageId}
  const record='[{"entries":[{"assistant":"reply"}]}]'
  await call('history',{name:'dialog-'+pageId,value:record})
  await call('history',{name:'lastView',value:index})
  await assert.rejects(call('history',{...del,removeId:require('node:crypto').randomUUID()}))
  await assert.rejects(call('history',{...del,pages:[{id:'bad',items:'[]'}]}))
  assert.equal(await call('history',{name:'dialog-'+pageId}),record)
  assert.equal(await call('history',{name:'lastView'}),index)
  assert.equal(JSON.parse(await call('history',{name:'sessions'}))[0].title,'private-title')
  const key=require('node:crypto').randomUUID()
  const version='version-'+pageId+'-'+key,draft='draft-'+pageId
  const old=JSON.parse(await call('history',{name:'sessions'}))[0]
  const variant={id:pageId,save:key,snapshot:'[{"text":"original-version"}]',journal:record,draft:'[{"text":"not-sent-private"}]'}
  const rename={...paged,value:index.replace('private-title','new-title'),pages:[{id:pageId,items:text}],variant}
  await call('history',rename)
  const renamed=JSON.parse(await call('history',{name:'sessions'}))[0]
  assert.equal(renamed.nameHash,await require('../desktop/revisions.js').nameCode(pageId,'new-title'))
  assert.notEqual(old.nameHash,renamed.nameHash)
  await assert.rejects(call('history',{...paged,value:JSON.stringify([renamed,{id:key,paged:true,title:' NEW-title '}]),pages:[]}),/重复/)
  await assert.rejects(call('history',{...rename,variant:{...variant,save:pageId,take:key,draft:'bad'}}))
  assert.equal(await call('history',{name:version}),variant.snapshot)
  assert.equal(await call('history',{name:draft}),variant.draft)
  assert(!fs.readFileSync(ownerFile).includes('not-sent-private'))
  await call('history',del)
  assert.equal(await call('history',{name:version}),null)
  assert.equal(await call('history',{name:draft}),null)
  assert.equal(await call('history',{name:'lastView'}),null)
  assert.equal(await call('history',{name:'dialog-'+pageId}),null)
  await assert.rejects(call('history',del))
  assert.equal(await call('history',{name:'display-'+pageId}),null)
  await call('history',{name:'sessions',value:'["unique-private-text"]'})
  const view=JSON.stringify([{id:'unique-private-text',provider:'codex',permission:'readonly'}])
  await call('history',{name:'lastView',value:view})
  const journalName='dialog-'+require('node:crypto').randomUUID()
  await call('history',{name:journalName,value:view})
  await call('history',{name:'preferences',value:'[{"budget":4096}]'})
  assert(!fs.readFileSync(ownerFile).includes('unique-private-text'))
  const {code}=await call('recoveryCode',credentials)
  await assert.rejects(call('setFingerprint',credentials))
  verified=true
  await call('setFingerprint',credentials)
  store.saveForReopen()
  store.db.close()
  store=start()
  assert(await store.restoreOnOpen())
  assert.equal(store.status().name,'First')
  await call('register',{...credentials,name:'Next'})
  assert.equal(await call('history',{name:'sessions'}),null)
  assert.equal(await call('history',{name:'lastView'}),null)
  assert.equal(await call('history',{name:journalName}),null)
  assert.equal(await call('history',{name:'preferences'}),null)
  await assert.rejects(call('history',{name:'sessions'},original),/变化/)
  await call('switchAccount',credentials)
  await call('setRemember',{...credentials,automatic:false})
  store.saveForReopen()
  store.db.close();store=start()
  assert(!await store.restoreOnOpen())
  await call('fingerprintLogin',{name:'First'})
  assert.equal(await call('history',{name:'sessions'}),'["unique-private-text"]')
  assert.equal(await call('history',{name:'lastView'}),view)
  assert.equal(await call('history',{name:journalName}),view)
  clock+=86400001
  assert(await store.expire(async()=>{}))
  await assert.rejects(call('useSaved',{name:'First'}))
  const next={name:'First',password:'Other-Forest!739x',code}
  await call('resetPassword',next)
  await assert.rejects(call('resetPassword',next))
  await assert.rejects(call('login',credentials))
  await call('login',next)
  assert.equal(store.status().fingerprint,false)
  assert.equal(await call('history',{name:'sessions'}),'["unique-private-text"]')
  assert.equal(await call('history',{name:'lastView'}),view)
  assert.equal(await call('history',{name:journalName}),view)
  await call('logout')
  console.log('PASS account lifecycle, encrypted history, switch, reopen, expiry, recovery')
}
test().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{
  store?.db.close()
  if(path.dirname(root)===path.resolve(os.tmpdir())&&path.basename(root).startsWith('harness-test-')){
    for(const name of fs.readdirSync(root))fs.unlinkSync(path.join(root,name))
    fs.rmdirSync(root)
  }
})
