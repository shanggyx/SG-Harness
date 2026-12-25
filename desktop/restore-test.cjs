'use strict'
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path')
module.exports=async({win,home,run,wait})=>{
  const root=await run('workspace')
  assert(path.relative(home,root).split(path.sep)[0]!=='..')
  fs.mkdirSync(path.join(root,'alpha'))
  for(let i=0;i<400;i++)fs.writeFileSync(path.join(root,'alpha',i+'.txt'),'ok')
  await run("(async()=>{session.title='恢复测试';session.items=Array.from({length:80},(_,i)=>({kind:i%2?'bot':'user',text:'消息 '+i+'\\n\\n'+('**示例文本** abcdefghijklmnop\\n\\n').repeat(48),turn:'t'+Math.floor(i/2),at:Date.now()+i}));session.journal=Array.from({length:200},(_,i)=>({turn:'p'+i,user:'请求'+i,assistant:'ABC'.repeat(2000)}));persist();rememberView();await saveJournal();return true})()")
  const navigate=async action=>{
    const done=new Promise(r=>win.webContents.once('did-finish-load',r))
    await action()
    await done
  }
  await run("call('logout').then(()=>true)")
  await navigate(()=>win.reload())
  await wait("document.querySelector('#credentials')")
  win.webContents.once('dom-ready',()=>run("window.observed={};new MutationObserver(()=>{const now=Math.round(performance.now());if(document.querySelector('#history .openChat'))observed.list??=now;if(document.querySelector('#messages .msg')?.getClientRects().length)observed.message??=now;if(document.querySelector('.health.ok'))observed.ready??=now}).observe(document.body,{subtree:true,childList:true,attributes:true})"))
  await navigate(()=>run("const login=document.querySelector('#credentials');login.elements.name.value='Alex';login.elements.password.value='Test-Demo!793xyz';login.requestSubmit()"))
  await wait("document.querySelector('.health.ok')")
  await wait("document.getElementById('messages').textContent.includes('消息 79')")
  console.log('Restore (ms after navigation)',await run('JSON.stringify(observed)'))
  assert(await run("session.journal.length>=200 && session.items.length===80"))
  if(process.argv.includes('--baseline-check'))return
  await wait("document.querySelectorAll('#messages .msg').length>=12")
  await run("$('earlier').click()")
  await wait("document.querySelectorAll('#messages .msg').length>=24")
  console.log('PASS initial paint and earlier messages')
  await run("$('projectMode').click();window.refs=[];desk.listen(e=>{if(e.event==='smoke.copy')refs.push(e.data.text)});true")
  for(const size of [225,450]){
    const deltas=await run("(()=>{document.querySelector('nav').style.setProperty('--nav-size','"+size+"px');const box=s=>document.querySelector(s).getBoundingClientRect(),mid=b=>b.left+b.width/2;return [mid(box('.projectMore'))-mid(box('.projectMore svg')),box('.chatModes').right-box('.projectHead').right,box('.chatModes').left-box('.projectHead').left,box('.chatModes').right-box('.chatRow').right]})()")
    console.log('Alignment',size,deltas)
    assert(deltas.every(n=>Math.abs(n)<1))
  }
  const check=await run("(()=>{const box=s=>document.querySelector(s).getBoundingClientRect(),grip=getComputedStyle($('navResize'),'::after');return [box('.projectBlock .chatRow').left-box('.projectHead').left,document.querySelectorAll('.chatCount').length,grip.backgroundColor]})()")
  assert(check[0]>=32&&check[1]===0&&check[2]==='rgba(0, 0, 0, 0)',JSON.stringify(check))
  const pos=await run("(()=>{const box=s=>document.querySelector(s).getBoundingClientRect(),r=box('#folder');$('history').style.minHeight='1200px';return {x:Math.round(r.left+40),y:Math.round(r.top+12),folder:r.top,foot:box('.foot').top,brand:box('.brand').top}})()")
  await run("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))")
  assert(await run("$('navScroll').scrollHeight>$('navScroll').clientHeight"))
  // A hidden smoke window has no OS focus. Send a real wheel gesture via Chromium.
  const input=win.webContents.debugger
  input.attach()
  try{
    await input.sendCommand('Input.dispatchMouseEvent',{type:'mouseWheel',x:pos.x,y:pos.y,deltaY:150,deltaX:0})
  }finally{input.detach()}
  await wait("$('navScroll').scrollTop>15")
  assert(await run("(()=>{const y=s=>document.querySelector(s).getBoundingClientRect().top;return !$('history').scrollTop&&y('#folder')<"+pos.folder+"&&y('.foot')==="+pos.foot+"&&y('.brand')==="+pos.brand+"})()"))
  await run("$('history').style.minHeight='';$('navScroll').scrollTop=0")
  console.log('PASS single navigation scroll, fixed header/footer and indentation',check)
  await run("document.querySelector('.projectMore').click();document.querySelector('#chatMenu .copyAbsolute').click()")
  await wait('refs.length===1')
  assert.equal(await run('refs[0]'),root)
  for(const id of ['projectMode','recentMode']){
    assert(await run("(async()=>{$('"+id+"').click();document.querySelector('.chatMore').click();document.querySelector('#chatMenu .copyAbsolute').click();return true})()"))
    await wait("refs.at(-1)===workspace+'#sg-harness-'+session.id")
  }
  await run("$('panel').click()")
  await wait("document.querySelector('[data-dir=alpha]')")
  await run("document.querySelector('[data-dir=alpha]').click();$('addFolder').click()")
  const enter=async name=>run("(()=>{const f=document.querySelector('.treeCreate input');f.value='"+name+"';f.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));return true})()")
  await enter('nested')
  await wait("document.querySelector('[data-dir=\"alpha/nested\"]')")
  await run("$('add').click()")
  await enter('note.txt')
  await wait("$('editor').open")
  assert.equal(await run("$('filename').value"),'alpha/nested/note.txt')
  assert(fs.existsSync(path.join(root,'alpha/nested/note.txt')))
  await run("$('editor').close()")
  await run("load().then(()=>true)")
  assert(await run("files.some(f=>f.path==='alpha/nested/note.txt')"))
  for(const name of ['../escape','note.txt','nul','bad:stream']){
    assert(await run("call('createEntry',{workspace,projectKey,parent:'alpha/nested',name:"+JSON.stringify(name)+"}).then(()=>false,()=>true)"))
  }
  console.log('PASS path copying, toolbar alignment, nested file and folder, collision and traversal checks')
  await run("window.resumableFile=new File([new Uint8Array(16*1024*1024).fill(65)],'sample.bin');const monitor=new MutationObserver(()=>{if($('transferProgress').value>0){monitor.disconnect();$('pauseAsset').click()}});monitor.observe($('transferProgress'),{attributes:true});importAssets([resumableFile]).then(()=>true)")
  const saved=await run("call('assetPaused').then(list=>list[0])")
  assert(saved.bytes>0&&saved.bytes<saved.size)
  await run("importAssets([resumableFile]).then(()=>true)")
  assert.equal(await run("queuedAssets.at(-1).id"),saved.id)
  console.log('PASS file import pause and resume in composer')
  await run("reset();current={turn:'layout'};session.switches={group:['one','two']};add('user','打开 transformer 文件夹');session.items[0].choice={group:'group',id:'one'};add('bot','请选择目录');reset(session);true")
  await wait("document.querySelectorAll('.messageVersions').length===2")
  const layout=()=>run("Array.from(document.querySelectorAll('#messages .msg'),m=>{const box=s=>m.querySelector(s).getBoundingClientRect(),v=box('.messageVersions'),t=box('.messageTime'),a=box('.messageActions');return [m.getBoundingClientRect().right-v.right,v.left-t.right,t.left-a.right,v.left,v.top]})")
  const move=(x,y)=>win.webContents.sendInputEvent({type:'mouseMove',x,y})
  move(2,2)
  await wait("getComputedStyle(document.querySelector('.msg.user .messageTime')).opacity==='0'")
  const before=await layout()
  assert(before.every(([edge,gap,actions])=>Math.abs(edge)<1&&gap>0&&actions>0&&actions<=7),JSON.stringify(before))
  const [x,y]=await run("(()=>{const b=document.querySelector('.msg.user').getBoundingClientRect();return [Math.round(b.left+15),Math.round(b.top+10)]})()")
  move(x,y)
  await wait("getComputedStyle(document.querySelector('.msg.user .messageTime')).opacity==='1'")
  assert.deepEqual(await layout(),before)
  console.log('PASS version controls flush right, time next to actions, stable on hover',before)

  move(2,2)
  await run("current={turn:crypto.randomUUID()};add('user','你是什么模型？');add('error','Gemini 未返回正文');reset(session);true")
  const visible="s=>getComputedStyle(document.querySelector(s)).opacity==='1'"
  await wait("("+visible+")('.msg.error .messageActions') && getComputedStyle(document.querySelector('.msg.bot .messageActions')).opacity==='0'")
  assert.equal(await run("document.querySelectorAll('.msg.error .messageAction').length"),3)
  const [ex,ey]=await run("(()=>{const b=document.querySelector('.msg.error').getBoundingClientRect();return [Math.round(b.left+10),Math.round(b.top+5)]})()")
  move(ex,ey)
  await wait("("+visible+")('.msg.error .messageTime')")
  await run("document.querySelector('.msg.error .messageAction').focus()")
  move(2,2)
  await wait("getComputedStyle(document.querySelector('.msg.error .messageTime')).opacity==='0'")
  await run("document.querySelectorAll('.msg.error .messageAction')[1].click()")
  await wait("pendingEdit?.retry && $('input').value==='你是什么模型？'")
  await run("cancelEdit();historyRows=[session];document.querySelectorAll('.msg.error .messageAction')[2].click()")
  await wait("!switchingChat && session.parentId && session.items.at(-1).kind==='error'")
  assert.equal(await run("session.journal.at(-1)?.assistant"),'')
  await run("current={turn:crypto.randomUUID(),hiddenTurn:true};add('user','/diff');add('tool','当前目录没有 Git 仓库');true")
  await wait("("+visible+")('.diffResult .messageActions') && getComputedStyle(document.querySelector('.msg.error .messageActions')).opacity==='0'")
  await run("current={turn:crypto.randomUUID(),hiddenTurn:true};add('user','打开目录');session.items.push({kind:'folder',turn:current.turn,hiddenTurn:true,message:'找到目录',paths:['demo'],at:Date.now()});reset(session);true")
  await wait("("+visible+")('.dirResult .messageActions') && document.querySelectorAll('.dirResult .messageAction').length===3")
  console.log('PASS latest error actions, hover-only timestamps, retry, branch and local result actions')
  await run("reset();current={turn:'spacing',hiddenTurn:true};session.switches={group:['one','two']};add('user','打开目录');session.items[0].choice={group:'group',id:'two'};session.items.push({kind:'folder',turn:current.turn,hiddenTurn:true,message:'已打开',paths:['demo'],at:Date.now()});current={turn:'next'};add('user','下一条');reset(session);true")
  await wait("document.querySelectorAll('.messageVersions').length===2")
  const gaps=await run("Array.from(document.querySelectorAll('.messageVersions'),v=>{const m=v.closest('.msg'),b=v.getBoundingClientRect();return [b.top-m.getBoundingClientRect().bottom,m.nextElementSibling.getBoundingClientRect().top-b.bottom]})")
  assert(gaps.every(([above,below])=>above>=4.5 && below>=12),JSON.stringify(gaps))
  console.log('PASS version spacing around folder result',gaps)
  await run(`(()=>{
    reset()
    current={turn:'denied',source:'Gemini',provider:'agy'}
    add('user','检查配置')
    const log=beginActivity({})
    recordActivity('stage.end',{label:'只读查看',status:'error',ms:1234})
    const error='Gemini · 客户端拒绝了工具调用'
    endActivity({status:'error',ms:1300,error,diagnostic:{code:'denied',title:'客户端拒绝了工具调用',
      phase:'调用工具',hint:'请打开相关项目',facts:{'退出码':0,'失败工具':'run_command','result.status':'SUCCESS',denied_actions:1}}})
    add('error',error)
    session.items=JSON.parse(displayPage(session).items)
    reset(session)
    openActivity(session.items.find(m=>m.kind==='activity'))
    return true
  })()`)
  await wait("document.querySelectorAll('#activityList .actLine[data-state=error]').length===2")
  for(const node of ["document.querySelector('.failureLink')","document.querySelectorAll('#activityList .actLine[data-state=error]')[0]","document.querySelectorAll('#activityList .actLine[data-state=error]')[1]"]){
    await run(node+".click()")
    await wait("$('actInspect').open && ['denied_actions','run_command','SUCCESS','请打开相关项目','调用工具'].every(k=>$('inspectBody').textContent.includes(k))")
    await run("$('inspectClose').click()")
  }
  await run("reset();current={turn:'legacy',provider:'codex',source:'Codex'};add('user','检查');beginActivity({});endActivity({status:'error'});add('error','RuntimeError · codex 退出码 1，请检查登录、模型额度和项目授权。');delete session.items[1].rows.at(-1).evidence;reset(session);document.querySelector('.failureLink').click()")
  await wait("$('actInspect').open && $('inspectBody').textContent.includes('旧版未记录具体原因') && !$('messages').textContent.includes('RuntimeError')")
  await run("$('inspectClose').click()")
  console.log('PASS saved error diagnostics, stage and final inspection, legacy fallback')
  assert(await run(`(()=>{
    reset()
    current={turn:'step31',source:'Gemini',provider:'agy'}
    add('user','查找 OBS 图标')
    const log=beginActivity({})
    recordActivity('model.request',{task:'查找 OBS 图标',history:[{role:'user',text:'检查配置'}],readonly:true})
    recordActivity('activity',{title:'工具失败',detail:'read_file · ERROR',state:'error',evidence:{tool:'read_file',fields:{路径:'obs.ini'},failure:'File not found'}})
    recordActivity('model.usage',{input:10,output:8,reasoning:2})
    recordActivity('agent.message',{content:'第一条答复'})
    recordActivity('model.usage',{input:30,output:18})
    recordActivity('agent.message',{content:'第二条答复 <img src=x> API_KEY=secret_marker'})
    endActivity({status:'completed_unverified',ms:900})
    const saved=JSON.parse(displayPage(session).items).find(m=>m.kind==='activity')
    const check=(...keys)=>keys.every(k=>$('inspectBody').textContent.includes(k))
    inspectActivity(saved,saved.rows[3])
    if(!check('查找 OBS 图标','第一条答复','检查配置','推理 Token')||check('第二条答复'))return false
    document.querySelector('.exchangeLink').click()
    if(!check('obs.ini','File not found','read_file'))return false
    document.querySelector('.exchangeBack').click()
    if(!check('第一条答复'))return false
    inspectActivity(saved,saved.rows[4])
    if(!check('第二条答复')||check('secret_marker')||$('inspectBody').querySelector('img'))return false
    saved.rows.splice(3,1)
    delete saved.rows[3].evidence
    add('bot','历史正文')
    inspectActivity(saved,saved.rows[3])
    if(!check('历史正文'))return false
    delete saved.rows[2].evidence
    inspectActivity(saved,saved.rows[2])
    $('inspectClose').click()
    return check('缺少具体错误')
  })()`))
  console.log('PASS restored request, tool exchange, multiple replies, escaping and historical fallback')
  await run(`(()=>{
    tab('account')
    const base=structuredClone(lastView)
    for(const a of Object.values(base.rows)){
      a.blocked='';a.disabled=false;a.cached=false
      a.windows=[{label:'每周',percent:65,at:123}]
    }
    base.at=123
    window.testQuota=base
    window.reads=[]
    requestQuota=async force=>{reads.push(force);return structuredClone(testQuota)}
    renderAccounts(base)
    $('toast').hidden=true
    base.busy=true
    $('refreshQuota').click()
    $('refreshQuota').click()
    return true
  })()`)
  await wait("reads.length>0 && $('refreshQuota').disabled")
  assert(await run("$('toast').hidden && reads.filter(Boolean).length===1"))
  await run("testQuota.busy=false;testQuota.at++;true")
  await wait("!$('refreshQuota').disabled && !$('toast').hidden && $('toast').textContent==='额度刷新成功' && $('studio').contains($('toast'))")
  await run("$('toast').hidden=true;syncQuota()")
  assert(await run("$('toast').hidden"))
  await run("Object.values(testQuota.rows)[0].cached=true;testQuota.at++;$('refreshQuota').click()")
  await wait("!$('toast').hidden && $('toast').textContent.startsWith('部分额度刷新成功')")
  await run("Object.values(testQuota.rows).forEach(a=>a.cached=true);testQuota.at++;$('refreshQuota').click()")
  await wait("$('toast').textContent.startsWith('额度刷新失败')")
  await run("requestQuota=async()=>{throw Error('offline')};$('refreshQuota').click()")
  await wait("!$('refreshQuota').disabled && $('toast').textContent==='额度刷新失败，请稍后重试'")
  console.log('PASS manual quota completion, duplicate click, silent polling, partial and failed refresh')
  const scenes=path.join(home,'obs-studio','basic','scenes')
  fs.mkdirSync(scenes,{recursive:true})
  fs.writeFileSync(path.join(scenes,'demo.json'),JSON.stringify({sources:[{name:'标志',settings:{file:path.join(home,'missing','logo.png')}}]}))
  fs.writeFileSync(path.join(root,'logo.png'),'test')
  await run("document.querySelectorAll('dialog[open]').forEach(d=>d.close());reset();session.noHistory=false;true")
  await run("submit('列出当前目录').then(()=>true)")
  assert(await run("session.items.at(-1).rows.some(r=>r.label==='alpha') && document.querySelector('.localRows')!==null"))
  await run("submit('查找 logo.png').then(()=>true)")
  await run("submit('OBS 里的配置好像有这个，你看看是哪个').then(()=>true)")
  assert(await run("session.items.at(-1).action==='refs'&&session.items.at(-1).rows[0].detail.includes('标志')&&document.querySelector('.localReference').textContent.includes('未找到文件')&&!session.journal.length"))
  await run("session.items=JSON.parse(displayPage(session).items);reset(session);true")
  assert(await run("document.querySelector('.localReference').textContent.includes('logo.png')"))
  await run("submit('打开 OBS 设置看看现在缺失的 logo').then(()=>true)")
  assert(await run("session.items.at(-1).rows.some(r=>r.missing)&&session.items.at(-1).rows.some(r=>r.candidate)&&!session.journal.length"))
  await run("reset();current={turn:'oldSearch',provider:'codex',source:'Codex'};add('user','看看有没有 logo.png');beginActivity({});endActivity({status:'error'});add('error','Codex 退出码 1');reset(session);document.querySelectorAll('.failureLink')[1].click()")
  await wait("session.items.at(-1).kind==='folder'&&session.items.at(-1).rows.some(r=>r.path.endsWith('logo.png'))")
  console.log('PASS local recovery from a failed Codex lookup')
  console.log('PASS read-only directory, contextual OBS reference, missing file and restored local card')
}
