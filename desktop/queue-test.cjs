'use strict'
module.exports=async({run,wait,shot,win})=>{
  let release,hold=false,tool=false
  const calls=[]
  const server=require('node:http').createServer((req,res)=>{
    let body=''
    req.setEncoding('utf8')
    req.on('data',s=>body+=s)
    req.on('end',()=>{
      const message=JSON.parse(body).messages.at(-1).content
      calls.push(message)
      const content=calls.length===1?'建议先验证 **导出范围**，再检查异常输入。\n\n1. 只导出当前筛选后的记录。\n2. 空结果保留表头，中文字段使用 UTF-8。\n3. 对引号、换行和逗号分别做回归测试。':'收到，已记录本轮要求。'
      const answer={id:'queue',model:'demo',choices:[{index:0,delta:{content},finish_reason:'stop'}],usage:{prompt_tokens:11,completion_tokens:8,total_tokens:19}}
      if(tool){
        tool=false
        answer.choices[0]={index:0,delta:{tool_calls:[{index:0,type:'function',id:'read1',function:{name:'list_files',arguments:'{}'}}]},finish_reason:'tool_calls'}
      }
      const send=()=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'})
        res.end('data: '+JSON.stringify(answer)+'\n\ndata: [DONE]\n\n')
      }
      if(hold){release=send;hold=false}
      else send()
    })
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const type=text=>run("$('input').value="+JSON.stringify(text)+";$('input').dispatchEvent(new Event('input'));true")
  const submit=async text=>{await type(text);await run("$('send').click()")}
  const block=async text=>{
    hold=true;release=null
    await submit(text)
    for(let i=0;!release&&i<200;i++)await new Promise(r=>setTimeout(r,50))
    if(!release)throw Error('No pending HTTP request')
  }
  try{
    await wait("ready && session && !document.body.classList.contains('opening')")
    await run("window.alertLog=[];desk.listen(({event,data})=>{if(event==='smoke.notice')alertLog.push(data)});conn={provider:'local',model:'demo',url:'http://127.0.0.1:"+server.address().port+"/v1'};update()")
    if(process.argv.includes('--notes-check')){
      await submit('以后用中文回答。本项目使用 pnpm。不用工具。')
      await wait("!running && session.journal.at(-1).user.includes('pnpm')")
      await run("reset();true")
      await submit('不用工具，简单打个招呼')
      await wait("!running && session.journal.length===1")
      if(!calls.at(-1).includes('使用中文回复')||!calls.at(-1).includes('使用 pnpm 管理依赖'))throw Error('Automatic notes missing on new chat')
      await run("openSettings('notes')")
      await wait("$('personalList').querySelector('button') && $('projectList').querySelector('button')")
      await shot('learned')
      await run("$('personalList').querySelector('button').click();$('projectList').querySelector('button').click();$('config').close()")
      if(await run("notesFor(session).includes('pnpm')"))throw Error('Did not forget project note')
      await submit('/diff')
      await wait("!running && document.querySelector('.diffResult')")
      await submit('不用工具，下一条消息')
      await wait("!running && session.journal.length===2")
      const gap=await run("(()=>{const box=document.querySelector('.diffResult');return box.nextElementSibling.getBoundingClientRect().top-box.getBoundingClientRect().bottom})()")
      if(gap<28)throw Error('Insufficient separation '+gap)
      console.log('PASS learned memory, new chat injection, forget and /diff spacing',gap)
      await shot('diff-card')
      for(const [i,prompt] of ['/files huawei','/files huawei','/read missing.txt','/find no_such_text_927','/locate no_symbol_927'].entries()){
        await submit(prompt)
        await wait("!running && document.querySelectorAll('.commandResult').length==="+(i+1))
      }
      const cards=await run("Array.from(document.querySelectorAll('.commandResult'),box=>[box.querySelector('b').textContent,box.nextElementSibling?.getBoundingClientRect().top-box.getBoundingClientRect().bottom])")
      if(cards[0][0]!=='项目中没有匹配项'||cards[2][0]!=='找不到文件'||cards.slice(0,-1).some(([,gap])=>gap<28))throw Error(JSON.stringify(cards))
      await run("document.querySelector('.commandHint').click()")
      if(await run("$('input').value")!=='/finddir huawei')throw Error('missing search suggestion')
      console.log('PASS command results',cards)
      await shot('command-card')
      return
    }
    await submit('CSV 导出需要关注哪些边界条件？请只回答，不用工具。')
    await wait("!running && session.journal.length===1")
    await block('先列出测试清单，按优先级排序。')
    await run("$('projectMode').click()")
    if(!await run("running && $('project').textContent==='默认工作区' && $('working').textContent==='默认工作区' && $('history').textContent.includes('默认工作区') && workspaceLabel('D:/example/草稿')==='草稿'"))throw Error('Default workspace label')
    await run("$('recentMode').click()")
    for(const [button,page] of Object.entries({goals:'goalPage',router:'routePage',quota:'accountPage',settings:'general',profile:'account',releases:'releases'})){
      const studio=page.endsWith('Page'),dialog=studio?'studio':'config'
      await run("$('"+button+"').click()")
      await wait("running && $('"+dialog+"').open && !"+(studio?"$('"+page+"')":"document.querySelector('[data-pane="+page+"]')")+".hidden")
      if(button==='quota')await wait("$('accountList').childElementCount>0")
      await run("$('"+dialog+"').close()")
      await wait("!$('"+dialog+"').open")
    }
    const rect=await run("(()=>{const n=$('navResize'),r=n.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+140),w:n.parentElement.offsetWidth}})()")
    for(const [type,dx] of [['mouseMove',0],['mouseDown',0],['mouseMove',50],['mouseUp',50]]){
      win.webContents.sendInputEvent({type,x:rect.x+dx,y:rect.y,modifiers:type==='mouseMove'&&dx?['leftButtonDown']:[],button:'left',clickCount:1})
      await new Promise(r=>setTimeout(r,120))
    }
    await wait("running && prefs.navWidth>"+(rect.w+20))
    await run("$('navResize').dispatchEvent(new MouseEvent('dblclick'))")
    await wait("!prefs.navWidth && $('navResize').parentElement.offsetWidth==="+rect.w)
    console.log('PASS default workspace, active sidebar tabs and drag/reset during execution')
    await submit('补充一条超长字段的用例。')
    await submit('临时要求')
    await run("document.querySelectorAll('.queueLabel')[1].click();$('queueText').value='先检查多行文本和中文编码。';$('queueSave').click()")
    await submit('删除这个要求')
    await run("document.querySelectorAll('[aria-label^=从队列]')[2].click();document.querySelector('[aria-label^=插队到]').click()")
    await type('整理今天的验收结果。')
    await run("$('scheduleMessage').click();$('queueSave').click()")
    await wait("session.waiting.length===3 && session.waiting[0].text.includes('多行') && document.querySelector('.chatSignals .working') && document.querySelector('.chatSignals .timed')")
    await type('最后再给我一份发布说明。')
    await wait("!$('send').disabled && $('send').title.includes('待发')")
    await new Promise(r=>setTimeout(r,500))
    await shot('queue')
    await run("document.querySelectorAll('[aria-label^=引导]')[1].click()")
    await wait("session.waiting[0].text.includes('超长')")
    release()
    await wait("!running && session.journal.length===4 && session.waiting.length===1 && session.unread && document.querySelector('.chatSignals .unread') && alertLog.some(x=>x.kind==='reply')")
    if(calls.length!==4||!calls[2].includes('超长')||!calls[3].includes('多行')||!await run("$('input').value.includes('发布说明')"))throw Error('Order / duplicate / draft')
    console.log('PASS queue order, edit, priority, guide fallback, draft, unread, notice')
    await run("window.originalRow=session;reset();reset(originalRow);true")
    await wait("!session.queueHold && session.waiting.length===1")
    await run("document.querySelector('.queuePause').click()")
    await run("window.beforeAlerts=alertLog.length;$('desktopAlerts').checked=false;$('desktopAlerts').dispatchEvent(new Event('change'));session.waiting[0].when=Date.now()-1;document.querySelector('.queuePause').click()")
    await wait("!running && session.journal.length===5 && !session.waiting.length")
    if(await run("alertLog.length!==beforeAlerts"))throw Error('Alerts still enabled')
    console.log('PASS switch, pause, schedule, disabled alerts')
    await block('暂停前的任务')
    await submit('先处理最高优先级任务')
    await run("document.querySelector('[aria-label^=立即插队]').click()")
    await wait("$('consent').open")
    await run("$('yes').click()")
    await new Promise(r=>setTimeout(r,520))
    release()
    await wait("!running && !session.waiting.length && session.journal.at(-1).user.includes('最高优先级')")
    if(calls.length!==7)throw Error('Force dispatch count '+calls.length)
    console.log('PASS safe stop and immediate priority')
    tool=true
    await block('请检查项目文件并列出需要修改的地方。')
    await submit('优先关注兼容性。')
    await run("document.querySelector('[aria-label^=引导]').click()")
    await wait("document.querySelector('#outbox').innerText.includes('等待接收')")
    release()
    await wait("!running && session.items.some(m=>m.steer && m.text.includes('兼容性')) && !session.waiting.length")
    if(calls.length!==9||!await run("session.journal.at(-1).user.includes('兼容性')"))throw Error('Duplicate or missing guide')
    await run("reset();true")
    await block('不用工具，准备新的清单')
    await run("window.second=session;switchChat(originalRow)")
    await wait("!switchingChat && session===originalRow && !running && liveRuns.has(second)")
    await submit('不使用工具，只回复测试结果')
    await wait("!running && session.journal.at(-1).user.includes('测试结果')")
    await run("switchChat(second)")
    await wait("!switchingChat && running && session===second")
    await submit('检查切换后的背景队列')
    await run("switchChat(originalRow)")
    await wait("!switchingChat && session===originalRow")
    release()
    await wait("!liveRuns.size && second.unread && second.journal.length===2 && !second.waiting.length")
    win.webContents.send('update',{event:'notice.open',data:{id:await run('second.id')}})
    await wait("session===second && !switchingChat && !document.querySelector('main').inert")
    console.log('PASS steering receipt, multiple sessions, background draining and notification navigation')
    await block('开发第一个功能')
    await run("switchChat(originalRow)")
    await wait("!switchingChat && session===originalRow")
    const before=calls.length
    await submit('开发第二个功能')
    await wait("liveRuns.get(originalRow)?.waiting && $('route').textContent.includes('等待项目')")
    await run("$('stop').click()")
    await wait("!running && session.stats.status==='paused' && liveRuns.has(second)")
    if(calls.length!==before)throw Error('Conflicting run leaked')
    await submit('再次开发第二个功能')
    await wait("liveRuns.get(originalRow)?.waiting")
    release()
    await wait("!liveRuns.size && originalRow.journal.at(-1).user.includes('再次开发') && second.journal.at(-1).user.includes('第一个功能')")
    console.log('PASS exclusive write lease, isolated cancellation and automatic release')
    await run("openSettings('notes');$('notesEnabled').checked=true;$('personalNote').value='STYLE_3816';$('projectNote').value='PROJECT_3816';$('saveNotes').click()")
    await wait("$('notesStatus').textContent.includes('已保存')")
    await run("$('config').close()")
    await submit('不用工具，只回复偏好')
    await wait("!running && session.journal.at(-1).user.includes('只回复偏好')")
    if(!calls.at(-1).includes('STYLE_3816')||!calls.at(-1).includes('PROJECT_3816'))throw Error('Missing notes')
    await run("session.noHistory=true")
    await submit('不用工具，只回复临时')
    await wait("!running")
    if(!calls.at(-1).includes('临时')||calls.at(-1).includes('_3816'))throw Error('Notes sent on a fresh turn')
    console.log('PASS saved preferences, project notes and one-turn opt out')
    await submit('/run echo sg-approval')
    await wait("$('gate').open")
    await run("$('later').click();switchChat(second)")
    await wait("session===second && !switchingChat && !running && liveRuns.get(originalRow)?.gate")
    await run("switchChat(originalRow)")
    await wait("!switchingChat && $('gate').open && $('command').textContent.includes('sg-approval')")
    await run("$('deny').click()")
    await wait("!running && !liveRuns.size")
    console.log('PASS deferred approval follows its own session')
    if(process.argv.includes('--notice-check')){
      const {Notification}=require('electron')
      if(!Notification.isSupported())throw Error('Windows notification not supported')
      const note=new Notification({title:'SG Harness · 后台通知测试',body:'队列测试完成，无需操作。',silent:true})
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('No Windows notice event')),9000)
        note.once('show',()=>{clearTimeout(timer);console.log('PASS Windows notification show');setTimeout(resolve,1500)})
        note.once('failed',(_,reason)=>{clearTimeout(timer);reject(Error(reason))})
        note.show()
      })
      note.close()
    }
  }finally{server.closeAllConnections();server.close()}
}
