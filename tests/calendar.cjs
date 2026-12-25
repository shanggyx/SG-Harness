'use strict'
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict')
const src=fs.readFileSync(require.resolve('../desktop/queue.js'),'utf8')
const next=vm.runInNewContext(src+'\nnextTaskTime')
const at=s=>+new Date(s+'T09:15')
const check=(rule,dates)=>{
  let last=+new Date(rule.start)-1
  for(const d of dates){
    last=next(rule,last)
    assert.equal(last,at(d),d)
  }
}
const monthly={start:'2024-01-31T09:15',unit:'month',every:1}
check(monthly,['2024-01-31','2024-02-29','2024-03-31','2024-04-30'])
assert.equal(next(monthly,at('2027-02-27')),at('2027-02-28'))
check({...monthly,every:3},['2024-01-31','2024-04-30','2024-07-31'])
check({...monthly,unit:'week',days:[0,2,4],every:2},['2024-01-31','2024-02-02','2024-02-12','2024-02-14'])
check({...monthly,unit:'week',days:[0]},['2024-02-05','2024-02-12'])
check({...monthly,unit:'day',every:3},['2024-01-31','2024-02-03','2024-02-06'])
for(const [unit,ms] of [['minute',60000],['hour',3600000]]){
  const then=at('2024-01-31')+ms*37*250
  assert.equal(next({...monthly,unit,every:37},then+1),then+ms*37)
}
assert(Number.isNaN(next({...monthly,every:0},Date.now())))
assert(Number.isNaN(next({...monthly,unit:'week',days:[]},Date.now())))
console.log('PASS calendar cadence, missed runs, week selection, month ends')
