'use strict'
// Standalone integration test. Requires playwright-core and a headless-only Chromium binary.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const {chromium}=require('playwright-core')
const read=name=>fs.readFileSync(path.join(__dirname,'../desktop',name),'utf8')
function between(src,from,to){
  const start=src.indexOf(from),end=to?src.indexOf(to,start):src.length
  assert.ok(start>=0&&end>start,from)
  return src.slice(start,end)
}
async function test(){
  const executablePath=process.env.CHROMIUM_HEADLESS_SHELL
  assert.match(path.basename(executablePath),/^(?:chrome-headless-shell|headless_shell)(?:\.exe)?$/)
  const browser=await chromium.launch({executablePath,headless:true,args:['--disable-background-networking','--disable-breakpad']})
  try{
    const page=await browser.newPage({viewport:{width:550,height:730},offline:true})
    page.setDefaultTimeout(2500)
    const errors=[]
    page.on('pageerror',err=>errors.push(err.message))
    const html=read('index.html'),activity=read('activity.js'),desk=read('desk.js')
    await page.setContent('<div id="feed" style="height:580px;overflow:auto;width:100%"><div id="welcome"></div><div id="messages"></div></div><div class="bottom">'+
      between(html,'<button id="resumeDecision"','<div class="composer">')+'<textarea class="composer"></textarea></div>')
    await page.addStyleTag({content:read('desk.css')+read('decisions.css')+'body{display:block}'})
    await page.addScriptTag({content:[
      "const $=id=>document.getElementById(id),historyRows=['one','two'].map(id=>({id,items:[]})),liveRuns=new Map()",
      "let session=historyRows[0],stream=null,current=null,inspectedRow=null",
      "const calls=[],call=async(op,data)=>{calls.push({op,...data});return true},persist=()=>{},outbox={approval(){}}",
      "const actText=x=>String(x||''),actRefresh=()=>{},desk={listen:cb=>window.deliver=cb};window.desk=desk",
      "for(const row of historyRows)liveRuns.set(row,{row,stats:{turn:row.id,firstReply:0},log:{rows:[],start:Date.now()},inputs:[]})",
      "function switchTo(i){session=historyRows[i];$('messages').replaceChildren();paintRecent();gateCard.sync()}",
      between(activity,'function actElement(','function actButton('),
      between(activity,'function appendActivity(','function boundActivity('),
      between(activity,'function recordActivity('),
      between(desk,'function show(kind','function add(kind'),
      between(desk,'function paintRecent(','function reset('),
      between(desk,'const inlineQuestions=','// Only the signed-in'),
    ].join('\n')})
    const send=(event,sessionId,data)=>page.evaluate(args=>deliver(args),{event,sessionId,data})
    const ask=(id,sessionId='one',options=[])=>send('approval.requested',sessionId,{
      id,kind:'question',title:'选择交付格式？<img src=x>',options,timeout:300,created_at:Date.now()/1000})
    const resolve=(id,sessionId,props)=>send('approval.resolved',sessionId,{id,kind:'question',approved:false,...props})
    const options=['表格','文档','纯文本','原始数据'].map(title=>({title,detail:'便于查看'}))
    const active='.replyQuestion:not(.closed) ',draft=page.locator(active+'textarea')
    await page.focus('.composer')
    await ask('a','one',options)
    assert.equal(await page.evaluate(()=>document.activeElement.className),'composer')
    assert.equal(await page.locator('#gate[open],img').count(),0)
    assert.equal(await page.locator(active+'.answerOption').count(),4)
    assert.ok(await page.isDisabled(active+'.primary'))
    await draft.fill('临时草稿')
    assert.ok(!await page.evaluate(()=>JSON.stringify(session).includes('临时草稿')))
    await page.evaluate(()=>{window.stale=document.querySelector('.answerFoot .primary');switchTo(1)})
    await ask('b','two')
    await page.evaluate(()=>stale.click())
    assert.equal(await page.evaluate(()=>calls.length),0)
    await draft.fill('开放问题回答')
    await draft.dispatchEvent('keydown',{key:'Enter',isComposing:true})
    assert.equal(await page.evaluate(()=>calls.length),0)
    await draft.press('Enter')
    await resolve('b','two',{answer:'开放问题回答'})
    assert.equal(await page.textContent('.answerText'),'你的回答 · 开放问题回答')
    await page.evaluate(()=>switchTo(0))
    assert.equal(await draft.inputValue(),'临时草稿')
    await page.locator(active+'.answerOption').nth(3).click()
    await page.evaluate(()=>{const submit=document.querySelector('.answerFoot .primary');submit.click();submit.click()})
    assert.deepEqual(await page.evaluate(()=>calls),[
      {op:'approve',id:'b',sessionId:'two',kind:'question',choice:'custom',answer:'开放问题回答'},
      {op:'approve',id:'a',sessionId:'one',kind:'question',choice:'D',answer:''}])
    await resolve('wrong','one',{answer:'串话'})
    assert.equal(await page.locator(active+'.primary').count(),1)
    await resolve('a','one',{answer:'原始数据 · 便于查看',choice:'D'})
    await page.evaluate(()=>{session.items=structuredClone(session.items);switchTo(0)})
    assert.equal(await page.locator('.replyQuestion button').count(),0)
    assert.ok((await page.textContent('.replyQuestion')).includes('原始数据'))
    assert.equal(await page.evaluate(()=>liveRuns.get(session).log.rows[0].title),'已回答')
    await ask('c')
    await resolve('c','one',{timed_out:true})
    assert.match(await page.textContent('#messages'),/等待已超时/)
    await ask('d')
    await page.click(active+'.answerFoot button:first-child')
    assert.equal(await page.evaluate(()=>calls.at(-1).choice),'stop')
    await resolve('d','one',{stopped:true})
    await send('approval.requested','one',{id:'p',kind:'permission',options:options.slice(0,3),title:'执行吗？',timeout:120,created_at:Date.now()/1000})
    assert.equal(await page.locator('#gate[open][data-kind=permission]').count(),1)
    await page.click('#deny')
    assert.equal(await page.evaluate(()=>calls.at(-1).kind),'permission')
    await send('approval.resolved','one',{id:'p',kind:'permission',approved:false})
    assert.deepEqual(errors,[])
    console.log('PASS inline requests, draft restore, submit, IME, isolation, history, timeout, stop and permission separation')
  }finally{await browser.close()}
}
test().catch(error=>{console.error(error);process.exitCode=1})
