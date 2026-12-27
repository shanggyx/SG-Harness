'use strict'
const assert=require('node:assert/strict')
const {contextPlan,chatHistory,historyPreview}=require('../desktop/turns.js')
const row={projectKey:'test',journal:Array.from({length:120},(_,i)=>({
  user:'第 '+i+' 轮：保持 '+i+'.json 不变',assistant:'完成检查 '.repeat(50)+i
}))}
row.focus='始终兼容旧数据'
row.compactThrough=118
row.journal[5].keep='pin'
row.journal[5].assistant='fixed'+'q'.repeat(900)+'end password: demo_secret'
row.journal[119].keep='omit'
row.journal[119].user='必须保留 never_send.cs'
row.journal[12].keep='omit'
row.journal[12].assistant='never_send.cs'
for(const budget of [4096,12288,24576]){
  const plan=contextPlan(row,'test','never_send.cs 22.json',{budget})
  const packet=JSON.stringify(plan.messages)
  assert(!packet.includes('never_send')&&!packet.includes('demo_secret'))
  assert(packet.includes('q'.repeat(900))&&packet.includes(row.focus))
  assert.equal(plan.details[5].kind,'pin')
  assert.equal(plan.details[119].kind,'omit')
  assert.equal(plan.details[12].used,0)
  assert(plan.details.some(d=>d.kind==='excerpt'))
  for(const d of plan.details)for(const line of d.lines)assert(plan.summary.includes(line))
  assert(plan.used<=budget)
  assert.deepEqual(plan,contextPlan(JSON.parse(JSON.stringify(row)),'test','never_send.cs 22.json',{budget}))
}
assert.deepEqual(chatHistory(row,'other'),[])
assert.deepEqual(chatHistory({...row,noHistory:true},'test'),[])
row.journal[4].keep='pin'
row.journal[4].assistant='大'.repeat(3500)
assert.throws(()=>chatHistory(row,'test','',{budget:4096}),/预算/)
assert(!contextPlan(row,'test').blocked)
assert.deepEqual(contextPlan(row,'test','',{budget:4096}).messages,[])
const long={projectKey:'a',journal:[{user:'test',assistant:'z'.repeat(12001),keep:'pin'}]}
assert(contextPlan(long,'a').blocked)
const limit={projectKey:'a',journal:Array.from({length:61},()=>({user:'a',assistant:'b',keep:'pin'}))}
assert(contextPlan(limit,'a').blocked)
console.log('PASS pin, exclusion, masked preview, compaction trace, budgets, persistence and isolation')

const short={projectKey:'s',compactThrough:2,journal:[
  {user:'first',assistant:'message'},
  {user:'hidden',assistant:'hidden',keep:'omit'},
  {user:'pin',assistant:'pin',keep:'pin'},
  {user:'latest',assistant:'yes'}]}
const packet=contextPlan(short,'s')
assert(packet.keptShorter)
assert.equal(packet.used,packet.raw)
assert.equal(packet.messages.length,3)
assert.equal(packet.details[2].kind,'pin')
assert(!JSON.stringify(packet.messages).includes('hidden'))

const unexpected=()=>assert.fail('typing rebuilt the full history plan')
assert.equal(historyPreview(short,'other','text',unexpected),'')
assert.equal(historyPreview({...short,noHistory:true},'s','text',unexpected),'')
assert.equal(historyPreview(short,'s','',(_,v)=>contextPlan(v,'s')),' · 历史约 '+packet.used.toLocaleString()+' Token')
assert.match(historyPreview(row,'test','请继续',unexpected),/发送时/)
assert.match(historyPreview(short,'s','x'.repeat(4097),unexpected),/发送时/)
assert.match(historyPreview({projectKey:'s',journal:[{user:'z',assistant:'x'.repeat(33000)}]},'s','简述',unexpected),/发送时/)
assert(contextPlan(row,'test','请继续').used>0)
console.log('PASS bounded draft preview, full send context and isolation')
