const assert=require('node:assert/strict')
const {chatHistory,contextPlan}=require('../desktop/turns.js')
const {usageSummary,usageFilter}=require('../desktop/usage.js')
const row={projectKey:'fixture',items:[]}, history=()=>chatHistory(row,'fixture')
const push=(kind,text,extra={})=>row.items.push({kind,text,...extra})
push('user','/find hidden',{local:true})
push('tool','INTERNAL')
push('user','interrupted')
push('bot','partial')
push('user','new issue')
push('note','INTERNAL')
push('bot','mid turn')
push('user','extra',{steer:true})
push('bot','final',{finalReply:true})
push('user','private',{hiddenTurn:true})
push('bot','private reply',{hiddenTurn:true,finalReply:true})
assert.deepEqual(history(),[{user:'new issue\nextra',assistant:'final'}])
assert.deepEqual(chatHistory(row,'other'),[])
row.noHistory=true
assert.deepEqual(history(),[])
row.noHistory=false
for(let i=0;i<12;i++){
 push('user','turn '+i+' api_key=test-marker')
 push('bot','x'.repeat(3500)+i,{finalReply:true})
}
assert.equal(contextPlan(row,'fixture').total,13)
assert(contextPlan(row,'fixture').compressed>0)
assert.equal(contextPlan(row,'fixture','',{budget:24576}).recent,13)
assert(history().at(-1).assistant.endsWith('11'))
const session={projectKey:'a',journal:Array.from({length:320},(_,i)=>({user:'检查第 '+i+' 个模块',assistant:'完成 '+i+' '+('记录已更新。'.repeat(180))}))}
session.journal[8].user='更正，原规则作废。触发条件调整至 57345 分。'
session.journal[12].user='接下来处理旧项目。\n结算需要查找 BILL_0707 交易代码，旧数据仍要读取。'
session.journal[23].assistant='注释内容\nzone_unicorn.py 由测试负责人维护。'
for(const budget of [4096,12288,24576]){
 const out=contextPlan(session,'a','查找 BILL_0707 zone_unicorn.py',{budget})
 assert(out.used<=budget && out.raw>out.used && out.compressed>0 && out.recent>0)
 assert(out.summary.includes('57345'))
 assert(out.summary.includes('BILL_0707')&&out.summary.includes('zone_unicorn.py'))
 assert(out.messages.at(-1).user.includes('319'))
 assert(out.messages.length<=61 && out.messages.every(m=>m.user.length<=12000&&m.assistant.length<=12000))
 assert.deepEqual(out,contextPlan(JSON.parse(JSON.stringify(session)),'a','查找 BILL_0707 zone_unicorn.py',{budget}))
}
session.focus='优先保持兼容'
session.compactThrough=318
assert(contextPlan(session,'a').summary.includes(session.focus))
assert.equal(contextPlan(session,'a').recent,2)
assert.equal(contextPlan(session,'b').messages.length,0)
assert.equal(contextPlan({...session,noHistory:true},'a').messages.length,0)
assert(!JSON.stringify(history()).includes('test-marker'))
const now=new Date('2026-05-03T08:00:00').getTime()
const rows=[
 {provider:'router',at:now,ms:3000,calls:[{source:'A',input:100,output:10,cached:10},{source:'B',input:900,output:30,cached:450}],status:'completed_passed'},
 {provider:'codex',ms:4500,known:true,input:200,output:5,requests:1,cached:0,status:'completed_failed_acceptance'},
 {provider:'router',at:now-86400000,ms:100,calls:[{source:'A',input:null,output:null,cached:null}],status:'error'},
 {provider:'local',ms:60,calls:[{source:'B',input:60,output:8,cached:null}],status:'completed_unverified'}]
const s=usageSummary(rows)
assert.deepEqual([s.count,s.errors,s.complete,s.input,s.output,s.cached,s.knownInput,s.verified,s.passed,s.p50,s.p95],[4,1,3,1260,53,460,1200,2,1,100,4500])
assert.equal(s.groups[0].name,'B')
assert.equal(s.groups[0].tasks.size,2)
assert.equal(usageFilter(rows,'router',1,now).length,1)
assert.equal(usageFilter(rows,'direct',0,now).length,2)
assert.equal(usageSummary([]).knownInput,0)
console.log('PASS bounded history, masking, isolation, weighted cache, per-model counts, date and route filters')

{
  const {forkChat}=require('../desktop/turns.js')
  const items=[{kind:'user',text:'question',turn:'b'},{kind:'activity',turn:'b',rows:[{text:'late event'}]},
    {kind:'bot',text:'first',turn:'b'},{kind:'user',text:'later',turn:'b',steer:true},
    {kind:'bot',text:'last',turn:'b',finalReply:true},{kind:'user',text:'next',turn:'c'}]
  const row={id:'p',workspace:'x',projectKey:'k',title:'old',items,journal:[{turn:'a',user:'old',assistant:'pinned',keep:'pin'},
    {turn:'b',user:'question\nlater',assistant:'last'},{turn:'c',user:'next',assistant:'future'}]}
  const fork=forkChat(row,items[2],'fork')
  assert.equal(fork.journal.length,2)
  assert.equal(fork.journal[1].assistant,'first')
  assert.equal(fork.journal[1].user,'question')
  assert(!JSON.stringify(fork.items).includes('late event'))
  fork.journal[0].keep='omit'
  assert.equal(row.journal[0].keep,'pin')
  assert.equal(forkChat(row,items[0],'ask').journal[1].assistant,'')
  assert.equal(forkChat(row,items[4],'reply').journal[1].assistant,'last')
  assert.equal(forkChat(row,items[4],'reply').items.length,5)
  const error={kind:'error',text:'RuntimeError',turn:'b'}
  const failed={...row,items:[items[0],error,items[5]],journal:[row.journal[0],row.journal[2]]}
  const branch=forkChat(failed,error,'retry')
  assert.equal(branch.journal.length,2)
  assert.equal(branch.journal[1].user,'question')
  assert.equal(branch.journal[1].assistant,'')
  assert.equal(branch.items.at(-1).kind,'error')
  assert.equal(branch.title,'分支 · question')
  failed.items[0].hiddenTurn=true
  assert.equal(forkChat(failed,error,'local').journal.length,1)
  console.log('PASS fork isolation, boundaries, steering, partial reply and truncated display')
}
