'use strict'
// Run with development Electron against the unpacked build. No real account or service.
const {app}=require('electron')
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
if(app.isPackaged)throw Error('Development Electron required')
const root=path.resolve(__dirname,'..','dist','SG Harness','resources','app')
app.setAppPath(root)
process.argv.push('--smoke')
const started=Number(process.env.SG_PROFILE_STARTED)||Date.now()
app.once('browser-window-created',(_,w)=>{
  console.log('Window created ms',Date.now()-started)
  w.webContents.once('dom-ready',()=>console.log('DOM ready ms',Date.now()-started))
})
const smoke=path.join(root,'desktop/smoke.cjs')
require(smoke)
require.cache[smoke].exports=async(win,home)=>{
  assert.equal(path.dirname(home),path.join(root,'.smoke'))
  const run=js=>win.webContents.executeJavaScript(js)
  const wait=async js=>{
    const until=Date.now()+30000
    while(Date.now()<until){
      if(await run('Boolean('+js+')'))return
      await new Promise(resolve=>setTimeout(resolve,60))
    }
    throw Error('Timeout: '+js)
  }
  await wait("document.querySelector('#credentials')")
  const login="const f=document.querySelector('#credentials');f.elements.name.value='Alex';f.elements.password.value='Test-Demo!793xyz';if(f.elements.repeat)f.elements.repeat.value=f.elements.password.value;f.requestSubmit()"
  await run(login)
  await wait("document.querySelector('.health.ok')")
  console.log('initial engine ms',await run('Math.round(performance.now())'))
  const id=await run("(async()=>{let v=await desk.call('account',{action:'add',name:'demo',model:'sample',provider:'api',url:'https://example.invalid/v1',key:'mock-credential',family:'codex',cap:10});return Object.keys(v.rows).find(k=>v.rows[k].name==='demo')})()")
  const status=()=>run("desk.call('accounts').then(v=>v.rows['"+id+"'].locked)")
  console.log('locked after add',await status())
  const relogin=async()=>{
    await run("desk.call('logout').then(()=>true)")
    const done=new Promise(resolve=>win.webContents.once('did-finish-load',resolve))
    win.reload();await done
    await wait("document.querySelector('#credentials')")
    await run(login)
    await wait("document.querySelector('.health.ok')")
    console.log('reopen engine ms',await run('Math.round(performance.now())'))
  }
  await relogin()
  assert.equal(await status(),false)
  await run("desk.call('account',{action:'forget',id:'"+id+"'}).then(()=>$('quota').click())")
  await wait("document.querySelector('.accountKey input')")
  await run("const input26=document.querySelector('.accountKey input');input26.value='sample-2';input26.focus();syncQuota()")
  await wait("document.activeElement===input26")
  assert.ok(await run("(()=>{const center=n=>n.getBoundingClientRect().top+n.offsetHeight/2;return ['.accountPrefs','.accountKey'].every(sel=>{const r=document.querySelector(sel);return [...r.children].filter(c=>!c.classList.contains('grow')).every(c=>Math.abs(center(c)-center(r))<1.5)})})()"))
  await run("input26.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))")
  await wait("document.querySelector('.keySaved')")
  await relogin()
  assert.equal(await status(),false)
  console.log('persisted after UI save and worker restart')
  await run("desk.call('account',{action:'forget',id:'"+id+"'}).then(()=>desk.call('saveModel',{provider:'api',url:'https://example.invalid/v1',model:'sample',key:'mock-direct'})).then(()=>true)")
  await relogin()
  assert.equal(await status(),true)
  await run("$('quota').click()")
  await wait("document.querySelector('.accountKey button')?.textContent==='沿用直连密钥'")
  await run("document.querySelector('.accountKey button').click()")
  await wait("document.querySelector('.keySaved')")
  await relogin()
  assert.equal(await status(),false)
  console.log('explicit reuse and restart OK')
  await run("submit('/diff')")
  await wait("!running&&session.items.length>1")
  assert.equal(await run('session.title'),'查看 Git 变更')
  await run("window.original26=session; $('recentMode').click();document.querySelector('.chatMore').click();document.querySelector('#chatMenu .newHere').click()")
  await wait("!switchingChat&&session!==original26&&session.workspace===original26.workspace")
  await run("window.second26=session;$('projectMode').click();document.querySelector('.projectMore').click();document.querySelector('#chatMenu .newHere').click()")
  await wait("!switchingChat&&session!==second26&&session.workspace===original26.workspace")
  assert.equal(await run("autoTitle(original26,'请帮我优化一下启动速度');original26.title"),'优化启动速度')
  assert.equal(await run("original26.renamed=true;autoTitle(original26,'修改标题');original26.title"),'优化启动速度')
  console.log('title, new chat from both menus OK')
  const u=require(path.join(root,'lib/update.cjs'))
  const resources=process.env.SG_TEST_RESOURCES||path.join(home,'fixture','resources')
  if(!process.env.SG_TEST_RESOURCES){
    // Exercise Electron's archive interception even without an installed build.
    const raw=require('original-fs')
    raw.mkdirSync(resources,{recursive:true})
    const bytes=Buffer.from('runtime fixture')
    raw.writeFileSync(path.join(resources,'default_app.asar'),bytes)
    const digest=require('node:crypto').createHash('sha256').update(bytes).digest('hex')
    raw.writeFileSync(path.join(resources,'runtime.sha256'),digest+'  resources/default_app.asar\n')
  }
  const runtime=await u.hash(path.join(resources,'runtime.sha256'))
  const t=Date.now()
  const choice=await u.choose({version:'3.8.26',runtime,full:{bytes:10},bytes:1},resources)
  console.log('Electron incremental',!!choice.incremental,'ms',Date.now()-t)
  assert.ok(choice.incremental)
}
require(path.join(root,'main.cjs'))
