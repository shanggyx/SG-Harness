'use strict'
// The encrypted session index owns pending messages. Never persist connection keys
// or automatically replay a task across a login, project or permission change.
function setupOutbox(){
  const tray=$('outbox'),dialog=$('queueDialog')
  let lastCount=-1
  const states=new WeakMap()
  const state=(row=session)=>{
    if(!states.has(row))states.set(row,{})
    return states.get(row)
  }
  for(const row of historyRows)if(row.waiting?.length)row.queueHold='已恢复待发消息，请确认后继续'
  const list=row=>row?.waiting||[]
  const next=(row=session)=>list(row).find(m=>!m.when||m.when<=Date.now())
  const inView=row=>row===session&&document.hasFocus()&&!document.hidden&&!document.querySelector('dialog[open]')
  const notice=(row,kind)=>{
    if(kind!=='read'&&prefs.desktopAlerts===false)return
    call('deskNotice',{id:row.id,kind,covered:row!==session||!!document.querySelector('dialog[open]')}).catch(failed)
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
    const active=liveRuns.get(row)
    const paused=active?.gate
    const area=actElement(line,'span','chatSignals')
    function icon(key,label){
      const part=actElement(area,'span',key)
      part.title=label;part.setAttribute('aria-label',label)
      return part
    }
    if(list(row).some(m=>m.when))icon('timed','有定时消息').append(lucide.createElement(lucide.icons.Clock))
    if(paused)icon('needsInput','等待操作审批').textContent='需确认'
    else if(active?.waiting)icon('queued',active.label).append(lucide.createElement(lucide.icons.Hourglass))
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
    }else if(liveRuns.get(session)?.gate)notice(session,'read')
  }
  window.addEventListener('focus',seen)
  document.addEventListener('visibilitychange',seen)
  document.addEventListener('close',()=>{seen();pump()},true)
  function open(id){
    const row=historyRows.find(r=>r.id===id)
    if(!row)return
    if(row!==session)return switchChat(row)
    seen()
    $('feed').scrollTop=$('feed').scrollHeight
    if(!document.querySelector('dialog[open]'))focusComposer()
  }
  function change(row=session){
    persist(row)
    if(row===session){render();update()}
  }
  function hold(reason,row=session){
    if(!list(row).length)return
    row.queueHold=reason
    change(row)
  }
  function restore(){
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
    if(/^\/(?:context|compact|goal|memory)(?:\s|$)/.test(text.trimStart())||folderIntent(text))return toast('会话管理和打开目录请在任务结束后直接操作')
    if(queuedAssets.length&&text.trimStart().startsWith('/'))return toast('本地命令不能附带文件')
    if(list(session).length>=24||text.length>50000)return toast('每个会话最多排队 24 条，单条最多 50,000 字')
    const item={id:crypto.randomUUID(),text,when,at:Date.now(),assets:queuedAssets.slice(),projectKey,selection:selection(),savedNotes:notesFor(session)}
    if(!list(session).length)delete session.queueHold
    session.waiting??=[]
    session.waiting.push(item)
    selections.set(session,selectionForChat())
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
  function remove(item,row=session){
    row.waiting=list(row).filter(m=>m!==item)
    if(!row.waiting.length)delete row.queueHold
    change(row)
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
        if(/^\/(?:context|compact|goal|memory)(?:\s|$)/.test(text.trimStart())||folderIntent(text)||item.assets.length&&text.trimStart().startsWith('/'))return toast('请直接发送此类命令')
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
    const row=session,q=state(row)
    if(q.injecting||q.dispatching||!running||q.stopping||item.assets.length||item.text.trimStart().startsWith('/'))return
    if(item.projectKey!==projectKey||JSON.stringify(item.selection)!==JSON.stringify(selection()))return hold('项目或连接已变化，请确认')
    q.injecting=item
    first(item)
    try{
      const sent=await call('steer',{sessionId:row.id,prompt:item.text})
      if(!sent&&q.injecting===item)q.injecting=null
    }catch(e){if(q.injecting===item)q.injecting=null;failed(e)}
    render()
  }
  function accepted(message,run){
    const {row}=run,q=state(row),item=q.injecting
    if(!item||item.text.trim()!==message)return
    q.injecting=null
    add('user',item.text,null,row,run.stats)
    row.items.at(-1).steer=true
    run.inputs.push(item.text)
    remove(item,row)
  }
  async function force(item){
    const turn=current?.turn
    if(!await consent('立即插队？','只停止本会话的当前任务。保留已修改的文件，归档本次停止产生的检查点，归档后无法直接续跑。','停止并插队'))return
    if(!list(session).includes(item)||!running||turn!==current?.turn||state().stopping)return
    if(item.projectKey!==projectKey||JSON.stringify(item.selection)!==JSON.stringify(selection()))return hold('项目或连接已变化，请确认')
    first(item)
    state().interrupt=item
    delete session.queueHold
    await stop()
  }
  async function stop(){
    const row=session,q=state(row)
    q.stopping=true
    if(!q.interrupt)hold('已停止当前任务')
    render()
    try{if(await call('stop',{sessionId:row.id,interrupt:!!q.interrupt})&&q.stopping&&row===session)$('route').textContent='正在等待安全停止点…'}
    catch(e){q.stopping=false;q.interrupt=null;hold('停止失败',row);failed(e)}
  }
  function render(){
    const {injecting,stopping,dispatching}=state()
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
        for(const m of rows){m.selection=selection();m.savedNotes=notesFor(session)}
      }
      delete session.queueHold
      selections.set(session,selectionForChat())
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
      else if(running&&!liveRuns.get(session)?.waiting&&current?.steer&&!item.assets.length&&!item.text.trimStart().startsWith('/')&&!item.when&&!injecting){
        action('引导当前任务，若本轮未接收则优先排队','CornerUpLeft',()=>guide(item),'引导')
      }
      if(i||item.when)action('插队到最前，下一条发送','ArrowUpToLine',()=>{first(item);pump()},'插队')
      if(running&&!injecting)action('立即插队，先停止当前任务','Zap',()=>force(item))
      action('编辑消息或设置时间','Pencil',()=>edit(item))
      action('从队列移除','Trash2',()=>{remove(item);pump()})
    }
  }
  function busy(){
    render()
    history()
  }
  function approval(on,row){
    history()
    if(on&&!inView(row))notice(row,'review')
  }
  async function finish({status,preempted},run){
    const {row}=run,q=state(row),forced=q.interrupt
    q.interrupt=null;q.injecting=null;q.stopping=false
    const ok=['completed_passed','completed_unverified','local'].includes(status)
    if(forced&&preempted&&status==='paused')hold('检查点已改变，请检查后继续',row)
    if(!ok&&(!forced||status!=='paused')&&list(row).length)row.queueHold='上一任务未完成，请检查后继续'
    if(!inView(row)&&!run.stats.local&&!(forced&&status==='paused'&&!row.queueHold)){
      row.unread=true
      notice(row,ok?'reply':'paused')
    }
    badge()
    if(row===session)render()
  }
  async function pump(row=session){
    if(!ready||!row||liveRuns.has(row)||row.queueHold||switchingChat)return
    const item=next(row),q=state(row),active=row===session
    if(!item||q.dispatching||active&&(running||pendingEdit||window.uploading||openingGoal||document.querySelector('dialog[open]')))return
    if(active&&pending)return hold('有未结束的检查点，请先续跑或归档')
    if(item.projectKey!==row.projectKey||active&&row.projectKey!==projectKey)return hold('项目已更换',row)
    const option=active?selectionForChat():selections.get(row)
    if(!option||JSON.stringify(item.selection)!==JSON.stringify({...safeSelection(option),noHistory:!!row.noHistory}))return hold('连接或权限已变化，请确认',row)
    q.dispatching=item
    if(active)render()
    try{
      if(active)await submit(item.text,false,null,null,item)
      else await dispatchWaiting(row,item,option)
    }catch(e){failed(e)}
    finally{
      q.dispatching=null
      if(list(row).includes(item))hold('未能发送，请检查连接和任务设置',row)
      if(row===session)render()
    }
  }
  function tick(){
    if(!ready)return
    for(const row of historyRows){
      if(!list(row).length)continue
      for(const item of list(row)){
        if(item.when&&item.when<=Date.now()&&!item.warned&&row.queueHold){
          item.warned=true
          notice(row,'due')
        }
      }
      pump(row)
    }
  }
  setInterval(tick,1500)
  return {mark,restore,enqueue,stop,finish,busy,approval,open,pump,accepted,remove,badge,
    get queued(){return !!next()},dispatching:row=>!!state(row).dispatching}
}
