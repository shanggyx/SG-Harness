'use strict'
// The encrypted session index owns pending messages. Never persist connection keys
// or automatically replay a task across a login, project or permission change.
function setupOutbox(){
  const tray=$('outbox'),dialog=$('queueDialog')
  let injecting,interrupt,dispatching,stopping=false,awaiting=false,owner,peek,lastCount=-1
  const list=row=>row?.waiting||[]
  const next=()=>list(session).find(m=>!m.when||m.when<=Date.now())
  const inView=row=>row===session&&!peek&&document.hasFocus()&&!document.hidden&&!document.querySelector('dialog[open]')
  const notice=(row,kind)=>{
    if(kind!=='read'&&prefs.desktopAlerts===false)return
    call('deskNotice',{id:row.id,kind,covered:row!==session||!!peek||!!document.querySelector('dialog[open]')}).catch(failed)
  }
  function badge(){
    const count=historyRows.filter(r=>r.unread).length
    if(lastCount===count)return
    lastCount=count
    const canvas=document.createElement('canvas')
    canvas.width=canvas.height=32
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='#1875d1';ctx.beginPath();ctx.arc(16,16,16,0,Math.PI*2);ctx.fill()
    ctx.fillStyle='white';ctx.font='bold '+(count>9?16:21)+'px Segoe UI'
    ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(count>99?'99+':String(count),16,16)
    call('deskNotice',{kind:'badge',icon:count?canvas.toDataURL():null}).catch(()=>{})
  }
  function mark(line,row){
    const active=running&&row===session
    const paused=active&&awaiting
    const area=actElement(line,'span','chatSignals')
    function icon(key,label){
      const part=actElement(area,'span',key)
      part.title=label;part.setAttribute('aria-label',label)
      return part
    }
    if(list(row).some(m=>m.when))icon('timed','有定时消息').append(lucide.createElement(lucide.icons.Clock))
    if(paused)icon('needsInput','等待操作审批').textContent='需确认'
    else if(active)icon('working','执行中')
    else if(row.unread)icon('unread','有新回复')
    else if(list(row).some(m=>!m.when))icon('queued','有待发消息').append(lucide.createElement(lucide.icons.ListOrdered))
    if(!area.childElementCount)area.remove()
  }
  function seen(){
    if(!session||!inView(session))return
    if(session.unread){
      delete session.unread
      persist()
      badge()
      notice(session,'read')
    }else if(awaiting)notice(session,'read')
  }
  function closePeek(){
    peek=null
    $('chatPeek').hidden=true
    $('peekBody').replaceChildren()
    document.querySelector('main').inert=false
    seen()
  }
  async function preview(row){
    if(row===session){closePeek();return}
    peek=row
    try{await readDisplay(row)}catch(e){if(peek===row)closePeek();throw e}
    if(peek!==row)return
    const body=$('peekBody')
    body.replaceChildren()
    $('peekTitle').textContent=row.title
    for(const m of row.items){
      if(!m.text||!['user','bot','tool'].includes(m.kind))continue
      const el=actElement(body,'div','msg '+(m.kind==='user'?'user':'peekAnswer'))
      if(m.kind==='tool')el.textContent=m.text
      else renderMarkdown(el,m.text)
    }
    if(!body.childElementCount)body.textContent='这个会话暂无文字消息'
    $('chatPeek').hidden=false
    document.querySelector('main').inert=true
    body.scrollTop=body.scrollHeight
  }
  $('closePeek').onclick=closePeek
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&peek&&!document.querySelector('dialog[open]'))closePeek()})
  window.addEventListener('focus',seen)
  document.addEventListener('visibilitychange',seen)
  document.addEventListener('close',()=>{seen();pump()},true)
  function open(id){
    const row=historyRows.find(r=>r.id===id)
    if(!row)return
    closePeek()
    if(row!==session)return switchChat(row)
    seen()
    $('feed').scrollTop=$('feed').scrollHeight
    if(!document.querySelector('dialog[open]'))focusComposer()
  }
  function change(){
    persist()
    render()
    update()
  }
  function hold(reason){
    if(!list(session).length)return
    session.queueHold=reason
    change()
  }
  function restore(){
    if(owner!==session){
      if(owner&&list(owner).length)owner.queueHold='请确认后继续'
      owner=session
      if(list(session).length)session.queueHold='已恢复待发消息，请确认后继续'
    }
    badge()
    render()
    seen()
  }
  function selection(){
    return {...safeSelection(),noHistory:!!session.noHistory}
  }
  function enqueue(text,when=0){
    if(!ready||switchingChat||pendingEdit||window.uploading||!session)return
    if(!text.trim()&&!queuedAssets.length)return toast('请输入消息或添加附件')
    if(/^\/(?:context|compact|goal)(?:\s|$)/.test(text.trimStart())||folderIntent(text))return toast('会话管理和打开目录请在任务结束后直接操作')
    if(queuedAssets.length&&text.trimStart().startsWith('/'))return toast('本地命令不能附带文件')
    if(list(session).length>=24||text.length>50000)return toast('每个会话最多排队 24 条，单条最多 50,000 字')
    const item={id:crypto.randomUUID(),text,when,at:Date.now(),assets:queuedAssets.slice(),projectKey,selection:selection()}
    if(!list(session).length)delete session.queueHold
    session.waiting??=[]
    session.waiting.push(item)
    if(!session.items.length){
      session.draftOnly=true
      if(!session.renamed)session.title=$('title').textContent=chatTitle(text.slice(0,34)||'定时消息',session)
    }
    window.queuedAssets=[]
    clearSentDraft()
    drawQueue()
    change()
    focusComposer()
    pump()
  }
  function remove(item){
    session.waiting=list(session).filter(m=>m!==item)
    if(!session.waiting.length)delete session.queueHold
    change()
  }
  function edit(item){
    if(switchingChat||window.uploading||pendingEdit||!ready)return
    const row=session,field=$('queueText'),date=$('queueDate')
    if(!item&&!$('input').value.trim()&&!queuedAssets.length)return toast('先输入要定时发送的内容')
    $('queueTitle').textContent=item?'编辑待发消息':'定时发送'
    $('queueSave').textContent=item?'保存':'加入队列'
    field.value=item?item.text:$('input').value
    const d=new Date(item?item.when:Date.now()+600000)
    date.required=!item
    date.value=item&&!item.when?'':new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16)
    $('queueForm').onsubmit=e=>{
      e.preventDefault()
      if(row!==session||item&&!list(row).includes(item))return dialog.close()
      const when=date.value?new Date(date.value).getTime():0
      if(date.value&&!(when>Date.now()))return toast('请选择将来的时间')
      const text=field.value
      if(item){
        if(!text.trim()&&!item.assets.length)return toast('请输入消息')
        if(/^\/(?:context|compact|goal)(?:\s|$)/.test(text.trimStart())||folderIntent(text)||item.assets.length&&text.trimStart().startsWith('/'))return toast('请直接发送此类命令')
        Object.assign(item,{text,when})
        delete item.warned
        change()
      }else enqueue(text,when)
      dialog.close()
    }
    dialog.showModal()
    field.focus()
  }
  $('scheduleMessage').onclick=()=>edit()
  function first(item){
    item.when=0
    session.waiting=[item,...list(session).filter(m=>m!==item)]
    change()
  }
  async function guide(item){
    if(injecting||dispatching||!running||stopping||item.assets.length||item.text.trimStart().startsWith('/'))return
    if(item.projectKey!==projectKey||JSON.stringify(item.selection)!==JSON.stringify(selection()))return hold('项目或连接已变化，请确认')
    injecting=item
    first(item)
    try{
      const sent=await call('steer',{prompt:item.text})
      if(!sent&&injecting===item)injecting=null
    }catch(e){if(injecting===item)injecting=null;failed(e)}
    render()
  }
  function accepted(message){
    const item=injecting
    if(!item||item.text.trim()!==message)return
    injecting=null
    add('user',item.text)
    session.items.at(-1).steer=true
    turnInput.push(item.text)
    remove(item)
  }
  async function force(item){
    const turn=current?.turn
    if(!await consent('立即插队？','将请求当前任务在安全点停止，再执行这条消息。已有文件修改会保留。若本次停止生成检查点，将归档它，不能直接续跑。其他检查点仍需手动处理。','停止、归档并插队'))return
    if(!list(session).includes(item)||!running||turn!==current?.turn||stopping)return
    if(item.projectKey!==projectKey||JSON.stringify(item.selection)!==JSON.stringify(selection()))return hold('项目或连接已变化，请确认')
    first(item)
    interrupt=item
    delete session.queueHold
    await stop()
  }
  async function stop(){
    stopping=true
    if(!interrupt)hold('已停止当前任务')
    render()
    try{if(await call('stop')&&stopping)$('route').textContent='正在等待安全停止点…'}
    catch(e){stopping=false;interrupt=null;hold('停止失败');failed(e)}
  }
  function render(){
    tray.replaceChildren()
    const rows=list(session)
    tray.hidden=!rows.length
    if(tray.hidden)return
    const head=actElement(tray,'div','queueHead')
    head.append(lucide.createElement(lucide.icons.ListOrdered))
    actElement(head,'b','','待发送 · '+rows.length)
    actElement(head,'small','',session.queueHold|| (stopping?'正在停止上一任务':running?'当前任务结束后依次发送':'按计划发送'))
    const pause=actElement(head,'button','queuePause',session.queueHold?'继续发送':'暂停')
    pause.onclick=async()=>{
      if(!session.queueHold)return hold('已暂停')
      if(session.projectKey!==projectKey||rows.some(m=>m.projectKey!==projectKey))return toast('项目已更换，请重新打开原项目')
      if(rows.some(m=>JSON.stringify(m.selection)!==JSON.stringify(selection()))){
        const ownerId=session.id,choice=selection()
        if(!await consent('继续发送待发消息？','待发内容将使用当前连接和权限。\n'+$('active').textContent+' · '+$('accessLabel').textContent,'确认继续')||ownerId!==session.id||JSON.stringify(choice)!==JSON.stringify(selection()))return
        for(const m of rows)m.selection=selection()
      }
      delete session.queueHold
      change()
      pump()
    }
    const section=actElement(tray,'div','queueRows')
    for(const [i,item] of rows.entries()){
      const line=actElement(section,'div','queueItem')
      const locked=item===injecting||!!dispatching||stopping
      const text=item.text||'分析附件'
      const description=actElement(line,'button','queueLabel')
      description.disabled=locked
      description.onclick=()=>edit(item)
      description.title=text
      description.append(lucide.createElement(lucide.icons[item.when?'Clock':'CornerDownRight']))
      if(item.when)actElement(description,'small','',new Date(item.when).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}))
      actElement(description,'span','',text)
      if(item.assets.length)actElement(description,'small','',item.assets.length+' 个附件')
      function action(title,icon,fn,label){
        const b=actButton(line,title,icon)
        if(label)b.append(label)
        b.disabled=locked
        b.onclick=fn
        return b
      }
      if(item===injecting)actElement(line,'small','','等待接收')
      else if(running&&current?.steer&&!item.assets.length&&!item.text.trimStart().startsWith('/')&&!item.when&&!injecting){
        action('引导当前任务，若本轮未接收则优先排队','CornerUpLeft',()=>guide(item),'引导')
      }
      if(i||item.when)action('插队到最前，下一条发送','ArrowUpToLine',()=>{first(item);pump()},'插队')
      if(running&&!injecting)action('立即插队，先停止当前任务','Zap',()=>force(item))
      action('编辑消息或设置时间','Pencil',()=>edit(item))
      action('从队列移除','Trash2',()=>{remove(item);pump()})
    }
  }
  function busy(){
    if(!running){awaiting=false;stopping=false}
    render()
    history()
  }
  function approval(on){
    awaiting=on
    history()
    if(on&&!inView(session))notice(session,'review')
  }
  async function finish({status,preempted}){
    const forced=interrupt
    interrupt=null;injecting=null;stopping=false;awaiting=false
    const ok=['completed_passed','completed_unverified','local'].includes(status)
    if(forced&&preempted&&status==='paused'){
      try{await call('archive',{preempted})}
      catch(e){hold('检查点已改变，请检查后继续');failed(e)}
    }
    if(!ok&&(!forced||status!=='paused')&&list(session).length)session.queueHold='上一任务未完成，请检查后继续'
    if(!inView(session)&&!current?.local&&!(forced&&status==='paused'&&!session.queueHold)){
      session.unread=true
      notice(session,ok?'reply':'paused')
    }
    badge()
    render()
  }
  async function pump(){
    if(!ready||running||dispatching||!session||session.queueHold||switchingChat||pendingEdit||window.uploading||openingGoal||document.querySelector('dialog[open]'))return
    const row=session,item=next()
    if(!item)return
    if(pending)return hold('有未结束的检查点，请先续跑或归档')
    if(item.projectKey!==projectKey||session.projectKey!==projectKey)return hold('项目已更换')
    if(JSON.stringify(item.selection)!==JSON.stringify(selection()))return hold('连接或权限已变化，请确认')
    dispatching=item
    render()
    try{
      await submit(item.text,false,null,null,item)
    }catch(e){failed(e)}
    finally{
      dispatching=null
      if(session===row&&list(row).includes(item))hold('未能发送，请检查连接和任务设置')
      render()
    }
  }
  function tick(){
    if(!ready)return
    for(const row of historyRows){
      for(const item of list(row)){
        if(item.when&&item.when<=Date.now()&&!item.warned&&row!==session){
          item.warned=true
          notice(row,'due')
        }
      }
    }
    pump()
  }
  setInterval(tick,1500)
  return {mark,restore,enqueue,stop,finish,busy,approval,open,pump,accepted,remove,preview,closePeek,badge,
    get peek(){return peek},get queued(){return !!next()},get dispatching(){return dispatching}}
}
