'use strict'
const {test}=require('node:test'), assert=require('node:assert/strict')
const vm=require('node:vm'), fs=require('node:fs'), path=require('node:path')
function fixture(){
  let now=10000,serial=0,enabled=true,count=0,waits=0,check=()=>true
  const timers=new Map(),events={},navigator={onLine:true}
  const target={addEventListener(name,fn){events[name]=fn}}
  const context={Date:{now:()=>now},navigator,document:target,window:target,
    setTimeout(fn,ms){timers.set(++serial,{fn,at:now+ms});return serial},
    clearTimeout(id){timers.delete(id)}}
  const make=vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../desktop/update-schedule.js'),'utf8')+'\ncreateUpdateSchedule',context)
  const job=make({check(manual){count++;return check(manual)},enabled:()=>enabled,waiting:()=>waits++})
  return {job,events,navigator,timers,count:()=>count,waits:()=>waits,enable:v=>{enabled=v;job.start()},
    setCheck:fn=>check=fn,async advance(ms){
      now+=ms
      for(const [id,{at,fn}] of [...timers])if(at<=now){timers.delete(id);await fn()}
      assert(timers.size<=1)
    }}
}
const six=21600000
test('Offline start and missed intervals coalesce, reconnect only when due',async()=>{
  const f=fixture()
  f.navigator.onLine=false
  f.job.start(3500)
  await f.advance(3500)
  await f.advance(3*six)
  assert.equal(f.waits(),1);assert.equal(f.count(),0)
  f.navigator.onLine=true
  f.events.online();f.events.online();f.events.focus()
  await f.advance(1)
  assert.equal(f.count(),1)
  f.events.online();await f.advance(six-1)
  assert.equal(f.count(),1)
  f.navigator.onLine=false;f.events.offline();await f.advance(60000)
  assert.equal(f.count(),1)
  f.navigator.onLine=true;f.events.online();await f.advance(1)
  assert.equal(f.count(),2)
  await f.advance(six)
  assert.equal(f.count(),3)
})
test('Manual check is allowed when disabled and stays silent after reconnect',async()=>{
  const f=fixture()
  f.navigator.onLine=false;f.job.start()
  f.enable(false);f.navigator.onLine=true;f.events.online()
  await f.advance(six)
  assert.equal(f.count(),0)
  await f.job.manual();await f.advance(six)
  assert.equal(f.count(),1)
  f.enable(true);await f.advance(1)
  assert.equal(f.count(),2)
})
test('Disconnect during check, sleep, and rapid network events never overlap',async()=>{
  const f=fixture()
  let finish
  f.setCheck(()=>new Promise(resolve=>finish=resolve))
  f.job.start();f.navigator.onLine=false;f.events.offline()
  await f.job.manual();f.events.focus()
  finish(false);await new Promise(setImmediate);await f.advance(six)
  assert.equal(f.count(),1)
  f.setCheck(()=>true);f.navigator.onLine=true
  f.events.online();f.events.focus();f.events.visibilitychange()
  assert.equal(f.count(),2)
  await f.advance(1);await f.advance(2*six)
  assert.equal(f.count(),3)
})