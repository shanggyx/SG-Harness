'use strict'
const $=id=>document.getElementById(id)
const call=window.desk.call
lucide.createIcons()
const labels={router:"自动分流 · 按任务选账号",configured:'项目 API',api:'自定义 API',local:'本地模型',codex:'ChatGPT · Codex',agy:'Gemini · Antigravity',gemini:'Gemini CLI',cursor:'Cursor CLI',t3:'Cursor · T3 Code',github:'GitHub Copilot',pi:'Pi',opencode:'OpenCode',offline:'本地工具'}
const states={local:'本地完成',completed_passed:'验证通过',completed_failed_acceptance:'验收失败',completed_unverified:'未独立验收',completed_needs_human:'待检查',sent:'已派发',paused:'已暂停',error:'执行失败'}
const modes={fast:'快速',balanced:'均衡',thorough:'深入'}
const intents={build:'新建',iterate:'迭代',migration:'迁移',debug:'排错',inspect:'只读审查',explain:'解释',unclear:'待明确'}
const api=p=>['configured','api','local'].includes(p)
let info,workspace,projectKey,files=[],pending,conn={provider:'router'},readonly=false,permission='default',running=false,ready=false,preview=false
let historyRows=JSON.parse(privateHistory.getItem('sessions')||'[]'),session,stream,routeTimer,current,gateId,revision,crlf
const projectInputs=createProjectInputs()
const knownTitles=new Set()
for(const row of historyRows){
  row.title=uniqueTitle(row.title,knownTitles)
  knownTitles.add(nameKey(row.title))
}
const drafts={}
let savedModels=[]
function savedModel(provider,url){
  try{
    const target=url.replace(/\/+$/,'')
    return savedModels.find(m=>m.provider===provider&&m.url===target)
  }catch{return null}
}
function keyHint(){
  const saved=savedModel($('provider').value,$('url').value.trim())
  $('key').placeholder=saved?'已加密保存 · 留空沿用，输入新密钥替换':'请输入 API Key'
  $('forgetModel').hidden=!saved
}
$('forgetModel').onclick=async()=>{
  const item=savedModel($('provider').value,$('url').value.trim())
  if(!item||!await consent('忘记已保存的密钥？',item.url,'忘记'))return
  savedModels=await call('saveModel',{...item,key:''})
  $('key').value=''
  keyHint()
}
const prefs=JSON.parse(privateHistory.getItem('preferences')||'[]')[0]||{}
// Runtime-only state, never serialize a connection key into history.
const liveRuns=new Map(), selections=new WeakMap()
function selectionForChat(){
  return {connection:{...conn},mode:$('mode').value,permission,readonly}
}
function canLeave(){
  return !switchingChat&&!window.uploading&&(!running||liveRuns.has(session))&&!$('gate').open
}
function attachRun(){
  const run=liveRuns.get(session)
  current=run?.stats
  liveActivity=run?.log
  stream=null
  running=!!run
  const option=selections.get(session)
  if(option&&session.projectKey===projectKey){
    conn={...option.connection};permission=option.permission;readonly=option.readonly
    $('mode').value=option.mode
  }
}
function renderRun(){
  const run=liveRuns.get(session)
  setBusy(!!run)
  gateCard.sync()
  if(!run)return
  if(run.partial)showStream(run)
  if(run.gate)showApproval(run)
  $('route').textContent=run.label
  metrics(run.stats)
}
async function readDisplay(row){
  if(!row||row.items)return
  if(!row.paged)throw Error('缺少会话记录')
  const [page,draft]=await Promise.all(['display-','draft-'].map(prefix=>call('history',{name:prefix+row.id})))
  hiddenData(row,'draft',JSON.parse(draft||'[]')[0])
  if(!page)throw Error('会话显示缓存不可用')
  row.items=JSON.parse(page)
}
async function readJournal(row,prefetched){
  if(!row)return
  await readDisplay(row)
  if(row.journal)return
  const same=row.projectKey===projectKey
  const record=same?JSON.parse((prefetched===undefined?await call('history',{name:'dialog-'+row.id}):prefetched)||'[]')[0]:null
  const journal=record?.key===projectKey?record.entries:[]
  const ids=new Set(journal.map(t=>t.turn))
  if(same)for(const t of eligibleTurns(row))if(!ids.has(t.turn))journal.push(t)
  const oldRuns=new Map(JSON.parse(privateHistory.getItem('runs')||'[]').map(r=>[r.turn,r]))
  const sources=new Map(row.items.filter(m=>m.kind==='bot'&&m.source).map(m=>[m.turn,m.source]))
  for(const t of journal){
    if(!t.turn||t.run)continue
    const past=oldRuns.get(t.turn)||(row.stats?.turn===t.turn?row.stats:null)
    if(past)t.run=turnRun(past)
    else if(sources.has(t.turn))t.run={source:sources.get(t.turn)}
  }
  Object.defineProperty(row,'journal',{value:journal,writable:true,configurable:true})
}
function turnRun({at,source,calls,partial,historyTokens,historyRaw,compressed,contextTurns,ms,provider,executor}){
  return {at,source,calls,partial,historyTokens,historyRaw,compressed,contextTurns,ms,provider,executor}
}
function saveJournal(row=session){
  if(!row.journal)return
  const name='dialog-'+row.id
  let value=JSON.stringify([{key:row.projectKey,entries:row.journal}])
  while(value.length>14500000&&row.journal.length>2){
    const drop=row.journal.findIndex((t,i)=>i>0&&i<row.journal.length-1&&t.keep!=='pin')
    if(drop<0)throw Error('会话存档已满，请开启新会话')
    row.journal.splice(drop,1)
    if(row.compactThrough>drop)row.compactThrough--
    value=JSON.stringify([{key:row.projectKey,entries:row.journal}])
  }
  return call('history',{name,value})
}
function planHistory(prompt='',row=session){
  const choice=prefs.budget||12288
  const budget=conn.provider==='local'?Math.min(choice,4096):choice
  return contextPlan(row,projectKey,prompt,{budget})
}
function consent(title,text,label,destructive=false){
  const d=$('consent')
  if(d.open)return false
  d.classList.toggle('destructive',destructive)
  d.classList.toggle('webPrompt',label==='启动预览'||label==='打开其他项目')
  $('previewFiles').hidden=label!=='打开其他项目'
  d.querySelector('.seal').replaceChildren(lucide.createElement(destructive?lucide.icons.Trash2:d.classList.contains('webPrompt')?lucide.icons.AppWindow:lucide.icons.ShieldCheck))
  $('question').textContent=title
  const [note,...lines]=text.split('\n')
  $('detail').textContent=note
  $('scope').hidden=!lines.length
  $('scope').textContent=lines.join('\n')
  $('yes').textContent=label
  d.returnValue=''
  d.showModal()
  return new Promise(resolve=>d.onclose=()=>{if(d.returnValue==='files')explorer.open();resolve(d.returnValue==='yes')})
}
function toast(text){
  const host=document.activeElement?.closest('dialog:modal')||document.querySelector('dialog:modal')||document.body
  host.append($('toast'))
  $('toast').textContent=text
  $('toast').hidden=false
  clearTimeout(toast.id)
  toast.id=setTimeout(()=>$('toast').hidden=true,4200)
}
function failed(e){toast((e.message||String(e)).replace(/^Error invoking remote method.*?Error: /,''))}
window.onunhandledrejection=e=>failed(e.reason)
function button(parent,label,action,css=''){
  const b=document.createElement('button')
  b.className=css
  b.textContent=b.title=label
  b.onclick=action
  $(parent).append(b)
}
let switchingChat=false,queuedChat
const history=createChatSidebar(prefs.sidebar??={})
async function switchChat(row){
  if(!switchingChat&&!canLeave())return toast('请先完成当前操作')
  if(!ready||switchingChat){queuedChat=row;return}
  if(row===session){const run=liveRuns.get(row);if(run?.gate)showApproval(run);return}
  if(!historyRows.includes(row))return
  switchingChat=true
  const loading=setTimeout(()=>document.body.classList.add('switchWait'),85)
  const previous=workspace
  $('feed').setAttribute('aria-busy','true')
  for(const b of $('history').querySelectorAll('[data-id]'))if(b.dataset.id===row.id)b.classList.add('pending')
  for(const node of document.querySelectorAll('main,nav>button,.foot'))node.inert=true
  try{
    // Never change workspaces until the encrypted records have been read.
    const [,same,record]=await Promise.all([readDisplay(row),
      row.workspace===workspace&&call('workspaceIdentity'),
      row.journal?null:call('history',{name:'dialog-'+row.id})])
    if(!same||same.workspace!==workspace||same.projectKey!==projectKey)await load(row.workspace)
    if(!row.journal)await readJournal(row,record)
    document.body.classList.remove('switchWait')
    reset(row)
  }catch(e){
    if(previous!==workspace)try{await load(previous)}catch{ready=false}
    history()
    failed(e)
  }finally{
    clearTimeout(loading)
    document.body.classList.remove('switchWait')
    for(const node of document.querySelectorAll('main,nav>button,.foot'))node.inert=false
    $('feed').setAttribute('aria-busy','false')
    switchingChat=false
    update()
    focusComposer()
    if(queuedChat){const next=queuedChat;queuedChat=null;await switchChat(next)}
  }
}
function displayPage(row){
  const items=[]
  let size=2
  for(let i=row.items.length-1;i>=0;i--){
    const m=JSON.stringify(row.items[i])
    size+=m.length+1
    if(size>320000)break
    items.push(m)
  }
  return {id:row.id,items:'['+items.reverse().join(',')+']'}
}
function persist(owner=session){
  if(!owner.items.length&&!owner.waiting?.length)return
  if(!historyRows.includes(owner)){
    // Local recovery, resume and goals can skip the prompt title pass.
    if(owner.title==='新会话'&&!owner.renamed&&!owner.parentId)
      autoTitle(owner,owner.items.find(m=>m.kind==='user')?.text||'')
    owner.title=chatTitle(owner.title,owner)
    projectInputs.forget(owner.id)
    delete owner.inputTitle
    if(owner===session)$('title').textContent=owner.title
  }
  const newest=owner.items.findLast(m=>m.at||m.start)
  owner.updatedAt=newest?.at||newest?.start||owner.stats?.at||owner.updatedAt
  historyRows=[owner,...historyRows.filter(r=>r.id!==owner.id)]
  try{
    const changed=historyRows.filter(row=>row===owner||!row.paged)
    const pages=changed.map(displayPage)
    const index=historyRows.map(({items,...row})=>({...row,paged:true}))
    privateHistory.setItem('sessions',JSON.stringify(index),pages).then(ok=>{
      if(ok)for(const row of changed)row.paged=true
    })
  }catch{toast('历史空间不足，本次记录暂未保存到磁盘')}
  history()
}
async function branchAt(item){
  if(running||switchingChat||!ready||window.uploading)return toast('请等待任务完成')
  if(pendingEdit)return toast('请先取消或发送编辑内容')
  if(session.projectKey!==projectKey)return toast('项目已变化，请重新打开会话')
  switchingChat=true
  try{
    const fork=forkChat(session,item,crypto.randomUUID())
    fork.title=chatTitle(fork.title,fork)
    const rows=[fork,session,...historyRows.filter(r=>r!==session)]
    const pages=rows.filter(r=>!r.paged).map(displayPage)
    const index=rows.map(({items,...r})=>({...r,paged:true}))
    const journal=JSON.stringify([{key:projectKey,entries:fork.journal}])
    if(!await privateHistory.setItem('sessions',JSON.stringify(index),pages,{id:fork.id,journal}))return
    for(const row of rows)row.paged=true
    historyRows=rows
    reset(fork)
    toast('已创建分支 · 共用项目文件，原聊天保留')
  }finally{switchingChat=false}
}
function messageTime(parent,item){
  const turn=item.turn
  const log=turn&&session.items.find(m=>m.kind==='activity'&&m.turn===turn)
  const record=turn&&(session.journal?.find(t=>t.turn===turn)?.run||
    (session.stats?.turn===turn?session.stats:null))
  const fallback=!item.at&&(record?.at||log?.start)
  const elapsed=record?.ms??log?.ms
  const ended=fallback&&item.kind==='bot'&&Number.isFinite(elapsed)
  const at=item.at||(ended?fallback+elapsed:fallback)
  if(!Number.isFinite(at)){
    actElement(parent,'span','messageTime','时间未记录').title='旧版没有保存这条消息的时间'
    return
  }
  const date=new Date(at)
  if(!Number.isFinite(date.getTime()))return
  const sameDay=date.toDateString()===new Date().toDateString()
  const full=date.toLocaleString('zh-CN',{hour12:false})
  const clock=date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})
  const stamp=actElement(parent,'time','messageTime')
  stamp.dateTime=date.toISOString()
  stamp.textContent=(fallback?(ended?'任务结束 ':'任务开始 '):'')+(sameDay?'':date.toLocaleDateString('zh-CN')+' ')+clock
  stamp.title=(fallback?(ended?'旧消息 · 任务结束于约 ':'旧消息 · 任务开始于 '):item.kind==='user'?'发送于 ':'收到于 ')+full
  stamp.setAttribute('aria-label',stamp.title)
}
function messageActions(div,item,raw){
  if(!item||!(raw??item.text))return
  const reply=['bot','error','tool','folder'].includes(item.kind)
  if(reply)div.classList.add('reply')
  const meta=actElement(div,'span','messageMeta')
  const actions=actElement(meta,'span','messageActions')
  messageTime(meta,item)
  const control=(name,icon)=>{
    const button=actButton(actions,name,icon)
    button.className='messageAction'
    return button
  }
  const copy=control('复制原文','Copy')
  copy.onclick=async()=>{
    try{
      let text=String(raw??item.text)
      if(item.finalReply&&text.length===40000){
        const original=session.journal.find(t=>t.turn===item.turn)?.assistant
        if(original?.endsWith(text))text=original
      }
      await call('copyMessage',{text})
      copy.replaceChildren(lucide.createElement(lucide.icons.Check))
      copy.classList.add('copied')
      clearTimeout(copy.timer)
      copy.timer=setTimeout(()=>{copy.classList.remove('copied');copy.replaceChildren(lucide.createElement(lucide.icons.Copy))},1500)
    }catch(e){failed(e)}
  }
  if((reply||item.kind==='user')&&item.turn&&!item.old&&!item.excluded){
    revisionButtons(actions,item,control)
    control('分支到新聊天','GitBranch').onclick=()=>branchAt(item).catch(failed)
  }
}
function renderDiff(div,text){
  const empty=text.trim()==='暂时没有未提交改动'
  const missing=text.trim()==='当前目录没有 Git 仓库'
  const error=text.startsWith('[error]')
  div.classList.add('diffResult')
  const head=actElement(div,'div','diffHeading')
  const glyph=actElement(head,'span','diffGlyph')
  glyph.append(lucide.createElement(lucide.icons[empty?'Check':error?'CircleAlert':'GitCompare']))
  const caption=actElement(head,'div','diffCaption')
  actElement(caption,'b','',missing?'当前目录不是 Git 仓库':empty?'工作区干净':error?'无法读取 Git 变更':'Git 变更')
  if(missing||empty||error){
    actElement(caption,'small','',missing?'打开包含 Git 仓库的项目后，再运行 /diff。':empty?'没有待提交的更改。':text.slice(7).trim())
    return
  }
  const partial=text.endsWith('… 仅预览前 39,960 个字符')
  const lines=text.trimEnd().split(/\r?\n/)
  const start=lines.findIndex(line=>line.startsWith('diff --git '))
  const status=start<0?lines:lines.slice(0,start)
  const patch=start<0?[]:lines.slice(start)
  const plus=patch.filter(l=>l.startsWith('+')&&!l.startsWith('+++ ')).length
  const minus=patch.filter(l=>l.startsWith('-')&&!l.startsWith('--- ')).length
  if(partial||status.length)actElement(caption,'small','',partial?'内容较长，仅统计预览部分':status.length+' 项变更')
  if(patch.length){
    actElement(head,'span','diffPlus','+'+plus)
    actElement(head,'span','diffMinus','−'+minus)
  }
  const details=actElement(div,'details','diffDetails')
  details.open=lines.length<=32
  actElement(details,'summary','',patch.length?'文件与逐行差异':'查看文件状态')
  const code=actElement(details,'div','diffCode')
  for(const line of lines.slice(0,1200)){
    const style=line.startsWith('@@')||line.startsWith('diff --git ')?'hunk':line.startsWith('+')?'added':line.startsWith('-')?'removed':''
    actElement(code,'div',style,line||' ')
  }
  if(lines.length>1200)actElement(code,'div','hunk','仅预览前 1,200 行')
}
function show(kind,text,source,attachments,target,item){
  $('welcome').hidden=true
  if(kind==='question')return inlineQuestions.draw(target||$('messages'),item)
  const div=document.createElement('div')
  div.className='msg '+kind
  if(kind==='error')text=failureText(text)
  if(kind==='bot')div.dataset.source=source||'助手'
  if(kind==='bot'&&item?.turn&&item.turn===current?.turn&&current.goal)div.dataset.goalTurn=item.turn
  if(kind==='bot'||(kind==='user'&&!text.trimStart().startsWith('/')))renderMarkdown(div,text,item)
  else if((kind==='tool'||kind==='error')&&item?.turn){
    const prompt=session.items.find(m=>m.kind==='user'&&m.turn===item.turn)?.text?.trim()||''
    if(kind==='tool'&&/^\/diff(?:\s|$)/i.test(prompt))renderDiff(div,text)
    else if(prompt.startsWith('/'))renderCommand(div,prompt,text,kind==='error')
    else div.textContent=text
  }
  else div.textContent=text
  if(kind==='error'&&item?.turn&&!div.classList.contains('commandResult')){
    const log=session.items.find(m=>m.turn===item.turn&&m.kind==='activity')
    const failure=log?.rows.findLast(r=>r.state==='error')
    if(failure){
      const reads=readSummary(log.rows)
      if(reads&&deniedLookup(log)){
        text=reads+'。部分访问被拒绝，未完成核查。'
        div.textContent=text
      }
      const details=actElement(div,'button','failureLink','查看详情')
      details.type='button'
      details.onclick=()=>inspectActivity(log,failure)
      const recovery=localRecovery(item)
      if(recovery){
        const retry=actElement(div,'button','failureLink',recovery.request.action==='configEdit'?'预览配置改动':recovery.request.savedOnly?'用已有记录分析':'在本机重新查找')
        retry.type='button'
        retry.onclick=()=>{
          if(!ready||running||pendingEdit||switchingChat||window.uploading||queuedAssets.length||outbox.queued||$('input').value.trim()||!session.items.includes(item)||session.projectKey!==projectKey)
            return toast('请先完成当前输入或任务')
          const next=localRecovery(item)
          if(!next)return toast('当前记录不足，未重新执行')
          return runFolder(next.prompt,next.request)
        }
      }
    }
  }
  if(attachments?.length)renderAssets(div,attachments)
  messageActions(div,item,text)
  const host=target||$('messages')
  host.append(div)
  if(!target)$('feed').scrollTop=$('feed').scrollHeight
  return div
}
function add(kind,text,attachments,row=session,stats=current){
  const current=stats
  const source=kind==='bot'?current?.source:undefined
  if(current?.goal&&kind==='bot'){
    // Keep the original prompt and timeline in the bounded display page.
    // Previous iterations have their own board jobs and handoff summaries.
    const recent=row.items.filter(m=>m.turn===current.turn&&m.kind==='bot')
    if(recent.length>=2){
      row.items.splice(row.items.indexOf(recent[0]),1)
      if(row===session)$('messages').querySelector('[data-goal-turn="'+current.turn+'"]')?.remove()
    }
  }
  row.items.push({kind,at:Date.now(),attachments,text:String(text).slice(kind==='user'?-50000:-40000),source,turn:current?.turn,hiddenTurn:current?.hiddenTurn})
  while(row.items.length>80)row.items.shift()
  if(row===session)return show(kind,text,source,attachments,null,row.items.at(-1))
}
// Parse visible Markdown first. Keep the full chat in the journal and prepend
// earlier display batches without losing the scroll anchor.
function paintRecent(progressive=false){
  const items=session.items.slice(),feed=$('feed'),messages=$('messages')
  let end=items.length
  const owner=session
  let nextFrame=0
  function prepend(batch=12){
    if(owner!==session||!messages.isConnected)return
    cancelAnimationFrame(nextFrame)
    const old=feed.scrollHeight
    const frag=document.createDocumentFragment()
    const start=Math.max(0,end-batch)
    $('earlier')?.remove()
    if(start){
      const more=document.createElement('button')
      more.id='earlier'
      more.textContent='查看更早的消息 · 还有 '+start+' 条'
      more.onclick=()=>prepend()
      frag.append(more)
    }
    for(let i=start;i<end;i++){
      const m=items[i]
      if(m.kind==='folder'){drawFolder(frag,m);continue}
      if(m.kind==='activity'){drawActivity(frag,m);continue}
      show(m.kind,m.text,m.kind==='bot'?oldSource(session,m):undefined,m.attachments,frag,m)
    }
    messages.prepend(frag)
    if(end===items.length)feed.scrollTop=feed.scrollHeight
    else feed.scrollTop+=feed.scrollHeight-old
    end=start
  }
  // Short chats should expose all branch controls as soon as switching completes.
  progressive=progressive&&items.length>12
  prepend(progressive?3:12)
  if(progressive&&end){
    const marker=$('earlier')
    nextFrame=requestAnimationFrame(()=>requestAnimationFrame(()=>{
      if(marker?.isConnected&&owner===session&&end===items.length-3)prepend(9)
    }))
  }
}
function reset(row,restoring=false){
  if(session&&(!restoring||session===row))selections.set(session,selectionForChat())
  closeActivity()
  commands.close()
  $('goalProgress').hidden=true
  if(!restoring&&permission==='full')permission='default'
  session=row||projectInputs.open()
  if(!session.journal)Object.defineProperty(session,'journal',{value:eligibleTurns(session),writable:true,configurable:true})
  if(session.projectKey&&session.projectKey!==projectKey){
    selections.delete(session)
    session.items.forEach(m=>m.excluded=true)
    session.journal=[]
    delete session.draft
    delete session.switches
    delete session.focus
    delete session.compactThrough
  }
  session.projectKey=projectKey
  $('title').textContent=session.title
  attachRun()
  restoreDraft()
  $('messages').replaceChildren()
  $('welcome').hidden=false
  $('backToParent')?.remove()
  const parent=historyRows.find(r=>r.id===session.parentId)
  if(parent){
    const back=document.createElement('button')
    back.id='backToParent'
    back.title=parent.title
    back.append(lucide.createElement(lucide.icons.CornerUpLeft),'返回原聊天')
    back.onclick=()=>switchChat(parent)
    $('title').after(back)
  }
  document.body.classList.remove('opening','previewHistory')
  $('messages').inert=false
  paintRecent(restoring||switchingChat)
  outbox.restore()
  rememberView()
  history()
  metrics(session.stats)
  renderRun()
  focusComposer()
}
function duration(n){return n==null?'—':n<1000?Math.round(n)+' ms':(n/1000).toFixed(2)+' s'}
function metrics(m){
  const check=m&&session?.items.find(x=>x.kind==='activity'&&x.turn===m.turn)?.numeric
  $('status').textContent=check||(m?states[m.status]||'执行中':'等待任务')
  $('time').textContent=duration(m?.ms)
  const first=m?.firstReply??m?.ttft
  $('ttft').textContent=first!=null?duration(first):!m?'等待任务':m.local?'本地操作':!m.status?'等待回复':m.status==='sent'?'外部派发':'null'
  $('ttft').title=m?.firstReply!=null?(m.firstStream?'从发送到首段可见文本':'从发送到首条完整回复，客户端未回传流式文本'):
    first!=null?'供应商上报的首个 Token 延迟':'没有可用的首段文本计时，不使用执行总耗时估算'
  $('cache').textContent=m?.known&&m.input?(100*m.cached/m.input).toFixed(2)+'%':'—'
}
const explorer=setupExplorer()
let inventoryTicket=0,folders=[]
// Keep the on-disk path and saved project keys stable across upgrades.
function workspaceLabel(path){
  if(path===info?.workspace)return '默认工作区'
  return path.split(/[\\/]/).filter(Boolean).pop()||path
}
async function load(path,owner,defer=false){
  const ticket=++inventoryTicket
  const view=await call(path?'open':'files',{path,defer})
  await projectInputs.prepare(view.workspace,view.projectKey)
  if(owner&&(switchingChat||owner!==session||view.workspace!==owner.workspace))return
  if(workspace!==view.workspace||projectKey!==view.projectKey){
    explorer.reset()
    preview=false
    $('preview').lastChild.textContent='预览'
    $('search').value=''
  }
  projectKey=view.projectKey
  workspace=view.workspace
  files=view.files
  folders=view.folders||[]
  if(defer){
    requestIdleCallback(async()=>{
      if(ticket!==inventoryTicket)return
      try{
        const listed=await call('files')
        if(ticket!==inventoryTicket||workspace!==listed.workspace||projectKey!==listed.projectKey)return
        files=listed.files;folders=listed.folders||[]
        updateReplyImages();explorer.refresh()
      }catch(e){if(ticket===inventoryTicket)failed(e)}
    },{timeout:500})
  }
  updateReplyImages()
  pending=view.pending
  $("continue").dataset.routed=view.routed?"1":""
  $('resume').hidden=!pending
  $('project').textContent=workspaceLabel(workspace)
  $('working').textContent=$('project').textContent
  $('project').title=workspace
  explorer.refresh()
}
async function edit(path){
  if(running)return
  let result
  try{result=path?await call('read',{path}):{text:'',mtime:null}}
  catch{return toast('无法作为文本打开。二进制文件可用回形针添加到附件库。')}
  revision=result.mtime
  crlf=result.text.includes('\r\n')
  $('filename').value=path||''
  $('filename').disabled=!!path
  $('code').value=result.text
  $('editor').showModal()
  $(path?'code':'filename').focus()
}
$('save').onclick=async()=>{
  const path=$('filename').value.trim()
  if(!path)return toast('请填写相对文件名')
  const text=crlf?$('code').value.replaceAll('\n','\r\n'):$('code').value
  await call('save',{path,text,mtime:revision})
  $('editor').close()
  await load()
  toast('已保存 '+path)
}
async function newChatIn(path){
  if(!ready||!canLeave())return toast('请先完成当前操作')
  switchingChat=true
  try{
    await load(path,null,true)
    reset()
  }catch(e){failed(e)}
  finally{
    switchingChat=false
    update()
    focusComposer()
    if(queuedChat){const next=queuedChat;queuedChat=null;await switchChat(next)}
  }
}
$('new').onclick=()=>{if(ready&&canLeave())reset()}
$('folder').onclick=async()=>{
  if(!ready||!canLeave())return
  switchingChat=true
  try{
    const path=await call('pick',{defaultPath:prefs.defaultWorkspace})
    if(path){await load(path);reset()}
  }catch(e){failed(e)}finally{switchingChat=false;update()}
}
$('add').onclick=()=>explorer.create(false)
$('addFolder').onclick=()=>explorer.create(true)
$('reload').onclick=()=>load()
$('panel').onclick=()=>{
  if(sideActivity){closeActivity();$('aside').hidden=false}
  else $('aside').hidden=!$('aside').hidden
}
$('closeActivity').onclick=closeActivity
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&sideActivity&&!document.querySelector('dialog[open],:popover-open'))closeActivity()
})
$('aside').hidden=true
$('chooseFolder').onclick=()=>$('folder').click()
$('records').onclick=()=>$('insights').click()
$('quota').onclick=$('quotaLink').onclick=()=>$('accountTab').click()
const now=new Date()
$('date').textContent=now.toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'long'})
$('greeting').textContent=(now.getHours()<6?'夜深了':now.getHours()<12?'早上好':now.getHours()<18?'下午好':'晚上好')+'，'+profile.name
$('diff').onclick=()=>submit('/diff')
$('preview').onclick=async()=>{
  if(running||switchingChat||!ready)return
  $('preview').disabled=true
  try{
    if(preview){
      await call('endPreview')
      preview=false
    }else{
      const plan=await call('previewInfo')
      if(!plan.available){
        if(await consent('当前项目没有网页入口','网页预览需要 index.html 或配置了 dev / start 的 package.json。查看文档、代码和图片可直接打开右侧文件面板。\n'+plan.workspace,'打开其他项目'))$('folder').click()
        return
      }
      if(!await consent('启动'+plan.kind+'预览？','将在这个目录运行预览命令并打开浏览器。请确认你信任该项目。\n'+plan.workspace,'启动预览'))return
      const res=await call('preview',{workspace:plan.workspace})
      preview=true
      await call('visit',{url:res.url})
    }
  }catch(e){
    const why=e.message.replace(/^.*?(?:RuntimeError · |\[error\] )/,'').slice(-300)
    toast('预览启动失败，请检查入口文件、项目依赖及端口。'+why)
  }finally{
    $('preview').disabled=running
    // During close Chromium may still report focus on a button inside the hidden dialog.
    const active=document.activeElement
    if(!running&&(active===document.body||active?.closest('#consent:not([open])'))){
      $('preview').focus({preventScroll:true})
    }
    $('preview').lastChild.textContent=preview?'停止预览':'预览'
  }
}
function pinChoices(view){
  const picker=$('routerPin'),prior=picker.value||'auto'
  picker.replaceChildren(new Option('自动委派 · 按任务与额度选择','auto'))
  for(const a of Object.values(view.rows)){
    const opt=new Option(a.name+(a.name!==a.model?' · '+a.model:'')+(a.blocked?' · '+a.blocked:''),a.id)
    opt.disabled=!!a.blocked
    opt.dataset.label=a.name
    picker.add(opt)
  }
  if(!Array.from(picker.options).some(o=>o.value===prior)){
    const old=new Option('已移除 · 请选择其他账号',prior)
    old.disabled=true
    picker.add(old)
  }
  picker.value=prior
}
function selectAccount(a){
  if(running)return toast('请在本轮结束后切换模型')
  if(a.blocked)return toast(a.blocked)
  if(permission==='full')permission='default'
  conn={provider:'router',pin:a.id,model:a.name}
  $('studio').close()
  if($('config').open)$('config').close()
  rememberView()
  update()
  toast('已指定 '+a.name+' · 不会自动改派')
}
function setup(){
  const id=$('provider').value
  const custom=id==='local'||id==='api'
  $('routerChoice').hidden=id!=='router'
  $('nativeField').hidden=!cliModels.includes(id)
  $('nativeModel').value=drafts[id]?.model||''
  $('fields').hidden=!custom
  $('login').hidden=custom||id==='offline'||id==='configured'||id==='router'
  $('login').disabled=!info.clients[id]
  $('login').textContent=id==='t3'?'打开 T3 Code':'打开客户端登录'
  const previous=drafts[id]||{}
  $('key').value=''
  $('url').value=previous.url||(id==='local'?'http://127.0.0.1:11434/v1':'https://api.openai.com/v1')
  $('model').value=previous.model||''
  keyHint()
  let desc={
    router:'打开文件由本机处理。纯对话优先使用路由池里的 API 或本地模型，编程按任务、额度和可用性选择。指定账号后仅使用该账号，不会自动改派。开启接续时，所选账号也会收到当前会话最近的问答。本机 SVM 辅助判断角色，工作流和多阶段协作可在侧栏「自动分流」设置。',
    local:'Ollama 或 LM Studio 等兼容 Chat Completions 的服务。请选择支持工具调用的模型。',
    api:'兼容 OpenAI Chat Completions，需支持流式返回和工具调用。',
    configured:info.configured?info.model+' · '+info.host+' · 使用环境或 .env 中的配置':'未检测到 API Key，请改用自定义 API。',
    offline:'可使用文件编辑、搜索、Git 变更和经确认的本地命令。',
    t3:'请先在 T3 的 Providers 登录 Cursor，并添加同一项目。任务将交给 T3，在那里查看结果与审批。',
    github:info.clients.github==='pi'?'通过已安装的 Pi 登录 GitHub Copilot。Pi 允许读写文件，禁用终端和 MCP。':'通过 GitHub Copilot CLI 登录。',
    pi:'在 Pi 窗口中输入 /login。仅开放文件工具。'
  }[id]||(cliModels.includes(id)?'通过本机客户端登录。可指定模型 ID，留空使用客户端默认模型。':'通过本机客户端完成登录，使用客户端默认模型。')
  if(!api(id)&&id!=='offline'&&id!=='router')desc+='\n'+(info.clients[id]?'已找到客户端，登录状态由客户端验证。':'未找到客户端，请安装后重启。')
  $('explain').textContent=desc
  $('apply').disabled=id==='configured'?!info.configured:!custom&&id!=='offline'&&id!=='router'&&!info.clients[id]
}
function setupConnection(){
  if(!ready)return
  if(conn.provider!=='router')drafts[conn.provider]=conn
  $('provider').value=conn.provider
  $('routerPin').replaceChildren(new Option(conn.pin?conn.model:'自动委派',conn.pin||'auto'))
  if(lastView)pinChoices(lastView)
  call('accounts').then(pinChoices).catch(failed)
  setup()
}
$('url').oninput=()=>{$('key').value='';keyHint()}
$('provider').onchange=setup
$('login').onclick=async()=>toast(await call('login',{provider:$('provider').value}))
$('options').onsubmit=async e=>{
  e.preventDefault()
  if(running)return toast('请在本轮结束后切换模型')
  const provider=$('provider').value
  if(readonly&&(provider==='t3'||(provider==='github'&&info.clients.github!=='pi')))
    return toast('当前连接没有已验证的只读模式，请切换客户端或先调整权限')
  const nativeID=cliModels.includes(provider)?$('nativeModel').value.trim():''
  if(nativeID&&!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,99}$/.test(nativeID))return toast('请检查客户端模型 ID')
  if(permission==='full'&&(provider!==conn.provider||nativeID!==(conn.model||'')))permission='default'
  const pinned=$('routerPin').selectedOptions[0]
  if(provider==='router'&&pinned?.disabled)return toast('指定账号不可用，请先检查密钥或切换账号')
  if(['api','local'].includes(provider)&&$('key').value.trim()){
    const data={provider,url:$('url').value.trim(),model:$('model').value.trim(),key:$('key').value.trim()}
    try{savedModels=await call('saveModel',data)}catch(err){failed(err);return}
    $('key').value=''
    if(provider!==$('provider').value||data.url!==$('url').value.trim())return
  }
  conn={provider}
  if(provider==='router'&&pinned&&pinned.value!=='auto')Object.assign(conn,{pin:pinned.value,model:pinned.dataset.label||pinned.text})
  if(nativeID)conn.model=nativeID
  if(cliModels.includes(provider))drafts[provider]=conn
  if(['api','local'].includes(provider)){
    Object.assign(conn,{url:$('url').value.trim(),model:$('model').value.trim()})
    drafts[provider]=conn
  }
  $('config').close()
  rememberView()
  update()
}
document.querySelectorAll('.close').forEach(b=>b.onclick=()=>b.closest('dialog').close())
const permissions={readonly:'只读',default:'默认权限',full:'完全访问'}
function setPermission(level){
  if(running||!Object.hasOwn(permissions,level))return
  if(level==='full'&&conn.provider!=='codex')return
  permission=level
  readonly=level==='readonly'
  rememberView()
  update()
}
setupAccessMenu()
$('accessMenu').addEventListener('beforetoggle',event=>{
  if(event.newState!=='open')return
  const p=conn.provider,codex=p==='codex'
  $('accessPath').textContent=labels[p]+' · '+workspace
  $('normalHint').textContent=codex?'Codex 可在当前工作区读写和运行命令，使用工作区沙箱。':
    api(p)?'使用项目工具。写文件、执行命令和委派子任务时审批。':
    p==='offline'?'本地浏览和搜索，执行 /run 和 /verify 前要求审批。':
    p==='router'?'按选中账号的客户端策略执行，API 工具按需审批。':'使用所选客户端自己的权限和审批设置。'
  $('fullHint').textContent=codex?'允许 Codex 访问工作区外的文件、运行命令和联网。仅用于可信任务。':'仅直连 ChatGPT · Codex 支持此档，其他客户端不自动提权。'
  const canRead=p!=='t3'&&(p!=='github'||info.clients.github==='pi')
  $('readHint').textContent=!canRead?'此客户端没有已验证的只读模式。':codex?'使用 Codex 只读沙箱，可查看项目，不能写入。':'只使用只读工具或客户端的审阅模式，禁止 /run 和 /verify。'
  for(const b of document.querySelectorAll('[data-access]')){
    const value=b.dataset.access
    b.setAttribute('aria-checked',String(permission===value))
    b.disabled=value==='full'&&!codex||value==='readonly'&&!canRead
  }
})
for(const b of document.querySelectorAll('[data-access]'))b.onclick=()=>{
  $('accessMenu').hidePopover()
  setPermission(b.dataset.access)
  focusComposer()
}
$('draftProject').onclick=async()=>{
  if(!canLeave())return toast('当前操作完成后可切换工作区')
  try{await load(prefs.defaultWorkspace||info.workspace)}catch(e){return failed(e)}
  $('config').close()
  reset()
}
$('continuity').onclick=()=>{
  session.noHistory=!session.noHistory
  if(!session.items.length)rememberView()
  else persist()
  update()
  toast(session.noHistory?'仅发送本轮消息，关闭期间的问答也不会加入后续上下文。':'已开启接续。执行模型可能来自其他供应商，将收到本会话的问答。')
}
const referenceEditor=setupReferences()
const markdownEditor=setupMarkdownEditor()
const commands=setupCommands()
const outbox=setupOutbox()
const composerHistory=setupComposerHistory()
function clearSentDraft(){
  $('input').value=''
  composerHistory.reset()
  draftChanged()
}
let routeRevision=0
function update(){
  const p=conn.provider
  const turns=session&&!session.noHistory?session.journal.length:0
  $('continuity').disabled=$('contextGauge').disabled=running||!ready
  $('continuity').setAttribute('aria-pressed',String(!session?.noHistory))
  $('continuity').querySelector('span').textContent=session?.noHistory?'仅本轮':turns?'接续 '+turns+' 轮':'接续对话'
  $('contextGauge').title='上下文设置 · /context · /compact'
  if(session&&session.projectKey!==projectKey)$('continuity').querySelector('span').textContent='项目已变更'
  $('active').textContent=conn.model||labels[p]
  $('models').title=labels[p]
  $('revModel').textContent=(conn.model||labels[p])+' · 切换模型'
  $('mode').hidden=!api(p)
  $('readonly').classList.toggle('on',readonly)
  $('readonly').classList.toggle('full',permission==='full')
  $('accessLabel').textContent=permissions[permission]
  $('readonly').setAttribute('aria-label','任务权限 · '+permissions[permission])
  $('scheduleMessage').disabled=!ready||window.uploading||!!pendingEdit
  const later=running||outbox.queued
  if($('send').classList.contains('sendLater')!==later){
    $('send').classList.toggle('sendLater',later)
    $('send').replaceChildren(lucide.createElement(later?lucide.icons.ListPlus:lucide.icons.ArrowUp))
  }
  markdownEditor.hint()
  if(later)$('sendHint').textContent=$('sendHint').textContent.replace('发送','排队')
  updatePrompt()
}
// Keep the typing path independent from toolbar updates and full history planning.
function updatePrompt(){
  referenceEditor.sync()
  markdownEditor.refresh()
  const p=conn.provider
  const later=running||outbox.queued
  const input=$('input'),prompt=input.value.trim()
  const send=$('send')
  const disabled=!!(!ready||window.uploading||(!prompt&&!queuedAssets.length))
  if(send.disabled!==disabled)send.disabled=disabled
  const title=later?'加入待发队列':!prompt&&queuedAssets.length?'发送并分析附件':'发送任务'
  if(send.title!==title)send.title=title
  const rows=Math.max(3,input.value.split('\n',9).length)
  if(input.rows!==rows)input.rows=rows
  clearTimeout(routeTimer)
  const revision=++routeRevision
  delete $('route').dataset.scope
  if(running)return
  const organize=!queuedAssets.length&&FileShelf.intent(prompt)
  if(organize){
    $('route').textContent=organize.title+' · 本机预览 · '+(readonly?'当前只读':'需勾选确认')
    $('route').title=organize.message
    $('route').dataset.scope=readonly?'readonly':'preview'
    return
  }
  const lookup=!queuedAssets.length&&localIntent(prompt)
  if(lookup){
    const label=lookup.savedOnly?'仅分析已有记录':{configEdit:'本机配置预览 · 需确认',obs:'只读核对 OBS 场景素材',list:'只读列目录',refs:'只读查配置引用',configs:'查找配置文件'}[lookup.action]||'本机文件搜索'
    $('route').textContent=label+' · 不调用模型'
    $('route').title=[lookup.drive&&lookup.drive+' 盘',lookup.scope,lookup.query].filter(Boolean).join(' · ')
    return
  }
  if(!prompt||prompt.startsWith('/')){
    $('route').title=''
    $('route').textContent=prompt.startsWith('/goal ')?'持续目标 · '+(conn.pin?conn.model:'自动分流'):'工作区 · '+$('project').textContent
    return
  }
  $('route').textContent=readonly?'只读 · 正在识别任务…':'正在识别任务…'
  $('route').title=''
  routeTimer=setTimeout(async()=>{
    const result=await call('plan',{prompt,attachments:queuedAssets.length>0,mode:$('mode').value,readonly,provider:p,permission})
    if(revision===routeRevision&&$('input').value.trim()===prompt&&!running){
      const hint=p==='router'&&!conn.pin&&result.roleHint
      const read=readonly||result.chat||['inspect','explain'].includes(result.intent)||!!(hint&&['ideas','review'].includes(hint.id))
      const scope=read?'只读':permission==='full'?'完全访问':'可能修改项目'
      const label=result.chat?'对话':result.intent==='inspect'?'审查':intents[result.intent]
      $('route').dataset.scope=read?'readonly':'edit'
      const detail=hint&&(!read||['ideas','review'].includes(hint.id))?hint.label:label
      $('route').textContent=scope+' · '+detail+' · '+(api(p)?modes[result.mode]:conn.pin?conn.model:labels[p])+historyPreview(session,projectKey,prompt,planHistory)
      $('route').title=result.chat?'纯对话不调用项目工具。自动委派优先使用路由池中已解锁且有预算的 API 或本地模型，指定账号和自定义规则优先。':[hint&&hint.source,result.intent_evidence,result.reason].filter(Boolean).join(' · ')
    }
  },70)
}
$('revCancel').onclick=cancelEdit
$('revModel').onclick=()=>$('models').click()
$('input').oninput=()=>{updatePrompt();draftChanged()}
$('mode').onchange=()=>{rememberView();update()}
$('input').onkeydown=e=>{
  if(e.isComposing||e.keyCode===229||commands.key(e)||markdownEditor.shortcut(e))return
  if(e.key==='Escape'&&pendingEdit){e.preventDefault();cancelEdit();return}
  if(e.key==='Enter'&&!e.shiftKey&&((!markdownEditor.open&&prefs.sendKey!=='ctrl')||e.ctrlKey)){e.preventDefault();$('send').click()}
}
document.onkeydown=e=>{
  if(ready&&!switchingChat&&e.ctrlKey&&!document.querySelector('dialog[open]')){
    if(e.key===','){e.preventDefault();$('settings').click()}
    if(e.key==='n')$('new').click()
    if(e.key==='o')$('folder').click()
  }
}
document.querySelectorAll('[data-prompt]').forEach(b=>b.onclick=()=>{
  const t=b.dataset.prompt
  if(t.startsWith('/'))return submit(t)
  composerHistory.prepare()
  $('input').value=t
  draftChanged()
  update()
  focusComposer()
})
$('archive').onclick=async()=>{
  if(!running&&await consent('归档当前检查点？','将解除续跑锁定，已写入的文件会保留。','归档')){
    await call('archive')
    await load()
  }
}
$('continue').onclick=()=>$('continue').dataset.routed?openRouter({resume:true}):submit(pending,true)
$('send').onclick=()=>{
  const raw=$('input').value,trimmed=raw.trim()
  return submit(!trimmed||trimmed.startsWith('/')?trimmed:raw)
}
$('goalAction').onclick=()=>running?$('stop').click():$('goals').click()
$('stop').onclick=outbox.stop
function setBusy(value){
  running=value
  $('fileEdit').disabled=value
  $('stop').hidden=!value
  outbox.busy()
  for(const id of ['mode','readonly','models','preview','reload','continue','archive','diff','add','addFolder'])$(id).disabled=value
  update()
}
async function submit(prompt,resume=false,ticket=null,goalRun=null,queued=null){
  commands.close()
  if(!ready||switchingChat||window.uploading||openingGoal&&!goalRun)return
  const assets=queued?queued.assets:queuedAssets
  if(!queued&&!ticket&&!resume&&!goalRun&&(running||outbox.queued&&!pendingEdit)&&!(current?.goal&&running&&prompt==='/goal pause'))return outbox.enqueue(prompt)
  if(!prompt&&assets.length)prompt='请只分析本轮附件，概括主要内容和关键发现，不使用工具。'
  if(!prompt)return
  if(!ticket&&!resume&&prompt==='/memory'){
    clearSentDraft();update();return openSettings('notes')
  }
  if(assets.length&&(ticket||resume||prompt.startsWith('/')))return toast('附件请随普通消息单独发送，或先移除附件')
  if(session.projectKey!==projectKey)return toast('项目目录已变化，请重新打开项目。')
  if(!ticket&&!resume&&/^\/goal(?:\s|$)/.test(prompt))return goalCommand(prompt)
  if(running)return
  if(!resume&&!ticket&&/^\/(context|compact)(?:\s|$)/.test(prompt))return handleContextCommand(prompt)
  const organize=!goalRun&&!ticket&&!resume&&!assets.length&&FileShelf.intent(prompt)
  if(organize)return FileShelf.open(organize,()=>readonly||running||!ready||switchingChat)
  const folder=!goalRun&&!ticket&&!resume&&!assets.length&&localIntent(prompt)
  if(pendingEdit&&(ticket||resume||!session.items.some(m=>m.turn===pendingEdit.turn)))return toast('请先取消当前编辑')
  if(folder&&!pendingEdit)return runFolder(prompt,folder)
  const local=!!folder||prompt.startsWith('/')&&!resume&&!ticket
  const provider=ticket||goalRun?'router':conn.provider
  if(!local&&!ticket&&provider==='router'&&conn.pin){
    const row=lastView?.rows[conn.pin]
    if(row?.locked){
      $('quota').click()
      return toast('请先保存指定账号的密钥 · '+row.name)
    }
  }
  if(!local&&provider==='offline')return $('models').click()
  if(!local&&!ticket&&((provider==='api'&&!conn.key&&!savedModel(provider,conn.url)&&needsApiKey(conn.url))||(['api','local'].includes(provider)&&!conn.url))){
    $('models').click();return toast('请补全连接信息。保存后会在本机账户中加密记住密钥。')
  }
  if(resume&&!ticket&&!api(provider))return toast('请切回原 API 连接续跑')
  const original=prompt
  let attachments,assetInputs
  if(assets.length){
    attachments=assets.map(a=>({...a,submitted:true}))
    window.uploading=true
    setBusy(true)
    $('route').textContent='正在准备附件…'
    $('stop').hidden=true
    try{assetInputs=await prepareAssets(attachments);await requireSoundSupport(assetInputs,conn)}
    catch(e){failed(e);return}
    finally{window.uploading=false;setBusy(false)}
  }
  const revision=pendingEdit?priorVersion(session,pendingEdit.turn):null
  const turn=crypto.randomUUID()
  const view=local||resume||ticket||goalRun?null:planHistory(prompt,revision?{...revision,journal:revision.entries}:session)
  if(view?.blocked){openSettings('memory');return toast('固定内容超过历史预算，请调高预算或取消部分固定。')}
  if(revision){
    switchingChat=true
    $('input').disabled=true
    try{
      if(!await createVersion(revision,turn,prompt,attachments))return
    }finally{switchingChat=false;$('input').disabled=false}
    if(folder)return runFolder(prompt,folder,turn)
  }
  return launchTurn(session,{prompt,turn,view,assetInputs,attachments,revision,queued,local,provider,resume,ticket,goalRun},selectionForChat())
}
async function launchTurn(row,task,option){
  const {prompt,turn,view,assetInputs,attachments,revision,queued,local,provider,resume,ticket,goalRun}=task
  const {connection,mode,permission,readonly}=option
  if(liveRuns.has(row))throw Error('该会话正在执行')
  if(!revision&&!goalRun&&!resume){
    const onlyFiles=attachments?.length&&!(queued?queued.text:row.draft?.text)?.trim()
    autoTitle(row,onlyFiles?inputLabel({assets:attachments}):prompt)
  }
  const stats={provider,goal:goalRun?.id,source:workerName(provider,provider==='configured'?info.model:connection.model),
    at:Date.now(),autoDispatch:provider==='router'&&!ticket&&!connection.pin,contextTurns:row.noHistory?0:view?.total||0,historyRaw:row.noHistory?0:view?.raw||0,historyTokens:view?.used||0,compressed:view?.compressed||0,turn,hiddenTurn:!!(row.noHistory||local||resume||ticket),
    calls:[],input:0,output:0,requests:0,cached:0,known:true,local,steer:!local&&!goalRun&&(api(provider)||provider==='router')}
  const run={row,stats,inputs:[prompt],reply:'',partial:'',started:performance.now(),label:local?'本地执行':labels[provider]+' · 正在处理…'}
  liveRuns.set(row,run)
  selections.set(row,option)
  if(row===session)current=stats
  if(!revision)add('user',resume?'续跑 · '+prompt:prompt,attachments,row,stats)
  if(queued)outbox.consumed(queued,row)
  if(local)row.items.at(-1).local=true
  run.log=beginActivity(view,row,stats)||null
  if(row===session){
    if(attachments&&!revision&&!queued)resetAssets()
    $('goalProgress').hidden=true
    if(!revision&&!queued)clearSentDraft()
    setBusy(true)
    $('route').textContent=run.label
  }
  persist(row)
  run.timer=setInterval(()=>{
    stats.ms=performance.now()-run.started
    if(row===session){metrics(stats);actRefresh(run.log,true);inlineQuestions.tick(run.gate)}
  },250)
  try{
    const data=ticket?{provider:'router',ticket}:{
      ...(local?{provider:'offline'}:goalRun?{provider:'router',pin:connection.pin||'auto',goalRun}:connection),prompt,context:view?.messages||[],readonly,assetInputs,
      autoDispatch:!local&&provider==='router',permission:(local||goalRun)&&permission==='full'?'default':permission,mode,resume}
    if(!local&&!resume&&!ticket&&!goalRun&&!row.noHistory&&!queued?.selection?.noHistory&&prefs.notesEnabled!==false){
      const previous=prefs.learnedNotes
      const count=noteLearning.learn(prefs,row,prompt,turn)
      if(previous!==prefs.learnedNotes){
        rememberPrefs()
        if(count)appendActivity(run.log,'已更新记忆与偏好',count+' 项 · 可在 /memory 查看或移除')
      }
    }
    const savedNotes=local||resume||row.noHistory||prefs.notesEnabled===false?'':queued?queued.savedNotes||'':notesFor(row)
    if(savedNotes)appendActivity(run.log,'已带入记忆与偏好',savedNotes.length+' 字符')
    await call('start',{...data,savedNotes,sessionId:row.id,workspace:row.workspace,projectKey:row.projectKey})
  }catch(e){await finish({error:e.message,status:'error'},run)}
}
async function dispatchWaiting(row,item,option){
  const prompt=item.text||'请只分析本轮附件，概括主要内容和关键发现，不使用工具。'
  const local=prompt.startsWith('/')
  const provider=local?'offline':option.connection.provider
  const attachments=item.assets.length?item.assets.map(a=>({...a,submitted:true})):undefined
  const assetInputs=attachments?await prepareAssets(attachments):undefined
  await requireSoundSupport(assetInputs,option.connection)
  const view=local?null:contextPlan(row,row.projectKey,prompt,{budget:Math.min(prefs.budget||12288,provider==='local'?4096:Infinity)})
  if(view?.blocked)throw Error('固定内容超出预算')
  if(row.queueHold||!row.waiting.includes(item)||liveRuns.has(row))return
  return launchTurn(row,{prompt,turn:crypto.randomUUID(),view,assetInputs,attachments,queued:item,local,provider},option)
}
async function finish(data,run){
  const {row,stats,log}=run
  if(run.finishing||liveRuns.get(row)!==run)return
  run.finishing=true
  clearInterval(run.timer)
  endActivity(data,log,row)
  if(row===session){stream?.remove();stream=null}
  if(run.gate){inlineQuestions.resolve(run,{});run.gate=null;gateCard.close(run)}
  if(data.error)add('error',data.error,null,row,stats)
  if(!stats.hiddenTurn&&(stats.goal&&data.status==='paused'||['completed_passed','completed_unverified','completed_failed_acceptance','completed_needs_human'].includes(data.status))){
    const reply=row.items.findLast(m=>m.turn===stats.turn&&m.kind==='bot')
    if(reply&&reply.text.trim()){
      reply.finalReply=true
      row.journal.push({user:run.inputs.join('\n'),assistant:run.reply||reply.text,turn:stats.turn,run:turnRun({...stats,ms:data.ms??stats.ms})})
      try{await saveJournal(row)}catch(e){row.queueHold='保存记录失败';failed(e)}
    }
  }
  row.stats={...stats,ms:data.ms??Math.round(performance.now()-run.started),status:data.status}
  if(!stats.local){
    const runs=JSON.parse(privateHistory.getItem('runs')||'[]')
    privateHistory.setItem('runs',JSON.stringify([...runs,row.stats].slice(-200)))
  }
  await outbox.finish(data,run)
  persist(row)
  if(row.workspace===workspace&&!switchingChat){
    try{await load(undefined,session)}catch(e){
      if(row.waiting?.length)row.queueHold='刷新项目失败，请检查后继续'
      failed(e)
    }
  }
  liveRuns.delete(row)
  if(row===session){
    liveActivity=null
    metrics(row.stats)
    if(stats.goal)$('goalAction').textContent='查看目标'
    setBusy(false)
    if(!switchingChat&&!document.querySelector('dialog[open]'))focusComposer()
  }else history()
  outbox.pump(row)
}
// Only the live request owns the draft and request ID. A restored or branched
// message contains the conversation, never the capability to submit an answer.
const inlineQuestions=(()=>{
  const nodes=new WeakMap()
  function tick(gate){
    if(!gate?.item)return
    const clock=nodes.get(gate.item)?.querySelector('.answerClock')
    if(!clock)return
    const seconds=Math.max(0,Math.ceil(gate.created_at+gate.timeout-Date.now()/1000))
    const label=Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0')+' 后暂停'
    if(clock.textContent!==label)clock.textContent=label
  }
  function draw(parent,item){
    const run=liveRuns.get(session),gate=run?.gate
    const card=actElement(parent,'section','replyQuestion')
    nodes.set(item,card)
    card.setAttribute('aria-label','会话提问')
    const head=actElement(card,'div','answerHead')
    const active=gate?.kind==='question'&&gate.item===item&&!item.status
    actElement(head,'span','',active?'请你回答':item.status||'等待已结束')
    actElement(card,'strong','answerTitle',item.text)
    if(!active){
      card.classList.add('closed')
      if(item.answer)actElement(card,'div','answerText','你的回答 · '+item.answer)
      return card
    }
    actElement(head,'span','answerClock')
    tick(gate)
    const buttons=gate.options.map(({title,detail},i)=>{
      const button=actElement(card,'button','answerOption')
      button.type='button'
      actElement(button,'kbd','',String(i+1))
      const label=actElement(button,'span','')
      actElement(label,'strong','',title)
      actElement(label,'small','',detail)
      button.onclick=()=>{
        if(gate.sending)return
        gate.selected=gate.selected===i?null:i
        if(gate.selected!=null)answer.value=''
        else answer.value=gate.draft||''
        refresh()
      }
      return button
    })
    const answer=actElement(card,'textarea','answerDraft')
    answer.rows=2;answer.maxLength=1500
    answer.placeholder=buttons.length?'也可以直接填写自己的回答…':'填写你的回答…'
    answer.setAttribute('aria-label','你的回答')
    answer.value=gate.selected==null?gate.draft||'':''
    const hint=actElement(card,'small','answerHint',run.stats.local?'仅用于本次本地检查。':'回答会发给当前模型，不授予操作权限。请勿输入密钥或密码。')
    hint.setAttribute('role','status')
    const foot=actElement(card,'div','answerFoot')
    const stop=actElement(foot,'button','','停止任务')
    const submit=actElement(foot,'button','primary','提交回答')
    stop.type=submit.type='button'
    function refresh(){
      const busy=!!gate.sending
      answer.disabled=stop.disabled=busy
      buttons.forEach((b,i)=>{
        b.disabled=busy
        b.setAttribute('aria-pressed',String(gate.selected===i))
      })
      submit.disabled=busy||(!answer.value.trim()&&gate.selected==null)
      submit.textContent=busy?'正在提交…':gate.selected!=null?'提交选项':'提交回答'
    }
    function current(){
      return card.isConnected&&nodes.get(item)===card&&session===run.row&&
        liveRuns.get(session)===run&&run.gate===gate&&!run.finishing&&!item.status
    }
    async function send(choice){
      if(!current()||gate.sending)return
      const text=choice==='custom'?answer.value.trim():''
      if(choice==='custom'&&!text)return
      gate.sending=true
      refresh()
      try{
        const ok=await call('approve',{sessionId:run.row.id,id:gate.id,kind:'question',choice,answer:text})
        if(!ok)throw Error('回答未送达，请查看任务状态。')
      }catch(e){
        gate.sending=false
        if(current()){hint.textContent=e.message;refresh()}
        else if(run.row===session&&run.gate===gate)redraw(item)
      }
    }
    stop.onclick=()=>send('stop')
    submit.onclick=()=>send(gate.selected==null?'custom':'ABCD'[gate.selected])
    answer.oninput=()=>{gate.draft=answer.value;gate.selected=null;refresh()}
    answer.onkeydown=e=>{
      if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){
        e.preventDefault();e.stopPropagation();submit.click()
      }
    }
    refresh()
    return card
  }
  function redraw(item){
    const old=nodes.get(item)
    if(old?.isConnected)old.replaceWith(draw(document.createDocumentFragment(),item))
  }
  function open(run){
    const {gate,row,stats}=run
    const item={kind:'question',text:gate.title,turn:stats.turn,hiddenTurn:stats.hiddenTurn,at:Date.now()}
    gate.item=item
    row.items.push(item)
    if(row.items.length>80)row.items.shift()
    run.partial=''
    if(row===session){
      stream?.remove();stream=null
      show('question',item.text,null,null,null,item)
    }
    persist(row)
  }
  function reveal(gate){
    nodes.get(gate.item)?.scrollIntoView({block:'nearest'})
  }
  function resolve(run,data){
    const item=run.gate.item
    if(!item)return
    item.status=data.stopped?'已停止':data.timed_out?'等待已超时':data.answer?'已回答':'等待已结束'
    if(data.answer){
      item.answer=data.answer
      run.inputs.push('本轮补充信息 · '+JSON.stringify({模型提问:item.text,用户回答:item.answer}))
    }
    if(run.row===session)redraw(item)
    persist(run.row)
  }
  return {draw,open,resolve,reveal,tick}
})()

// A visible permission is always session and request bound. Text answers never grant it.
const gateCard=(()=>{
  const buttons=['allow','deny','gateC']
  let clock,owner,question
  function current(){return owner&&session===owner.row&&liveRuns.get(session)===owner&&owner.gate===question}
  function sync(){
    const run=liveRuns.get(session)
    $('resumeDecision').hidden=!run?.gate||$('gate').open
    if(run?.gate)$('resumeDecision').textContent=run.gate.kind==='question'?'回到待回答的问题':'查看待确认操作 · '+run.gate.reason
  }
  function close(run){
    if(owner&&run&&owner!==run)return
    clearInterval(clock)
    owner=question=null
    if($('gate').open)$('gate').close()
    $('command').textContent=''
    $('gateAnswer').value=''
    sync()
  }
  function updateHint(){
    if(!current())return
    const custom=$('gateAnswer').value.trim()
    $('gateCommit').disabled=!custom||!!question.sending
    $('gateCommit').textContent='拒绝并补充'
    $('gateHint').textContent='自定义回答会拒绝本步。'+(owner.stats.local?'只有点 A 才执行。':'补充说明会传给当前模型。授权仅限点击 A。')
  }
  function show(run){
    if(!run?.gate||run.row!==session)return
    const data=run.gate
    if(data.kind==='question'){sync();inlineQuestions.reveal(data);return}
    if(owner&&question!==data)close(owner)
    owner=run;question=data
    if(data.kind!=='permission')return
    $('gate').dataset.kind=data.kind
    $('gateType').textContent='等待授权'
    $('reason').textContent=data.title
    $('command').textContent=String(data.command||'').replace(/[\u202a-\u202e\u2066-\u2069]/g,x=>'\\u'+x.charCodeAt(0).toString(16))
    $('gateScope').textContent=data.reason+'  ·  '+data.workspace
    const refresh=()=>{
      const remain=Math.max(0,Math.ceil(data.created_at+data.timeout-Date.now()/1000))
      $('gateClock').textContent=remain+' 秒后拒绝'
    }
    clearInterval(clock);refresh();clock=setInterval(refresh,1000)
    buttons.forEach((id,i)=>{
      const el=$(id)
      el.hidden=!data.options[i]
      if(el.hidden){el.onclick=null;el.disabled=true;return}
      el.querySelector('strong').textContent=data.options[i].title
      el.querySelector('small').textContent=data.options[i].detail
      el.disabled=!!data.sending
      el.onclick=()=>submitChoice(run,data,'ABCD'[i])
    })
    $('gateAnswer').value=data.draft||''
    $('gateAnswer').placeholder='或写明不执行的原因和其他要求…'
    $('gateAnswer').disabled=!!data.sending
    $('gateAnswer').oninput=()=>{data.draft=$('gateAnswer').value;updateHint()}
    $('gateCommit').onclick=()=>submitChoice(run,data,'custom')
    $('later').disabled=!!data.sending
    updateHint()
    if(!$('gate').open)$('gate').show()
    $('gate').scrollTop=0
    sync()
  }
  async function submitChoice(run,data,choice){
    if(!current()||owner!==run||question!==data||data.sending)return
    const answer=choice==='custom'?$('gateAnswer').value.trim():''
    if(choice==='custom'&&!answer)return
    data.sending=true
    for(const id of [...buttons,'gateCommit','later','gateAnswer'])$(id).disabled=true
    try{
      const accepted=await call('approve',{sessionId:run.row.id,id:data.id,kind:data.kind,choice,answer})
      if(!accepted&&current()&&data===question)throw Error('本次选择已失效，请查看任务状态。')
    }catch(e){
      if(current()&&data===question){data.sending=false;show(run);$('gateHint').textContent=e.message}
    }
  }
  $('resumeDecision').onclick=()=>show(liveRuns.get(session))
  $('later').onclick=()=>{if(current()){clearInterval(clock);$('gate').close();sync();$('resumeDecision').focus({preventScroll:true})}}
  $('gate').onkeydown=e=>{
    if(e.key==='Escape'&&!e.isComposing){e.preventDefault();e.stopPropagation();$('later').click()}
    else if(e.target===$('gateAnswer')&&e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();e.stopPropagation();$('gateCommit').click()}
  }
  return {show,close,sync}
})()
function showApproval(run){gateCard.show(run)}
function showStream(run){
  stream??=show('bot','',run.stats.source)
  stream.raw=run.partial
  if(!stream.frame){
    const target=stream
    target.frame=requestAnimationFrame(()=>{
      target.frame=null
      if(target.isConnected)renderMarkdown(target,target.raw)
    })
  }
  $('feed').scrollTop=$('feed').scrollHeight
}
window.desk.listen(({event,data,sessionId})=>{
  if(event==='notice.open')return outbox.open(data.id)
  if(event==='smoke.notice')return
  if(event==='quit.request'){
    consent('结束正在执行的任务？','退出会中断当前工作。未保存的内容可能丢失。','结束并退出').then(yes=>{if(yes)call('quit')})
    return
  }
  if(event==='fatal'){
    for(const run of liveRuns.values())finish({status:'error',error:data.error},run)
    ready=false
    $('health').textContent=data.error
    $('health').parentNode.classList.remove('ok')
    update()
    return
  }
  if(event==='upgrade.progress'){
    $('pauseUpdate').hidden=data.percent>=100
    $('updateProgress').value=data.percent
    $('updateStatus').textContent=data.percent===100?'正在核验安装包…':'下载进度 '+data.percent+'%'
    return
  }
  const row=sessionId?historyRows.find(r=>r.id===sessionId):session
  const run=liveRuns.get(row)
  if(!run||run.finishing)return
  const active=row===session,current=run.stats
  if(event==='agent.steered')outbox.accepted(data.message,run)
  recordActivity(event,data,run.log,current)
  if(event==='done')return finish(data,run)
  if(event==='session.waiting'||event==='session.started'){
    run.waiting=event==='session.waiting'
    run.label=run.waiting?data.reason:'正在执行'
    if(run.waiting)appendActivity(run.log,data.reason,'其他会话正在使用同一项目或执行名额')
    if(active)$('route').textContent=run.label
    history()
    return
  }
  if(event==='stage.start'&&['t3','cursor'].includes(data.provider)){current.known=false;current.partial=true}
  if(event==='stage.start'){
    current.source=workerName(data.provider,data.model)
    current.executor=data.provider
    current.primaryChild=!!data.primaryChild
    current.stages=(current.stages||0)+1
  }
  if(!current.primaryChild&&data.agent?.startsWith('sub_')&&['agent.message','agent.delta'].includes(event))return
  const visibleReply=['agent.delta','agent.message'].includes(event)&&data.content?.trim()
  if(!current.local&&current.firstReply==null&&(visibleReply||event==='approval.requested'&&data.kind==='question')){
    current.firstReply=Math.max(0,Math.round(performance.now()-run.started))
    current.firstStream=event==='agent.delta'
    if(active)metrics(current)
  }
  if(event==='goal.progress'&&active){
    if(data.state==='running'&&data.batch>1&&data.summary){
      actRecord('上轮交接',data.summary)
      if(data.batch%5===0)persist()
    }
    $('goalProgress').hidden=false
    $('goalProgress').querySelector('span').textContent=data.title+' · '+data.note
    $('goalAction').textContent=data.state==='running'?'暂停':'查看目标'
    if(data.state==='running')$('route').textContent=data.note
  }
  if(event==='agent.delta'){
    run.partial+=data.content
    if(active)showStream(run)
  }
  if(event==='agent.message'){
    if(active){stream?.remove();stream=null}
    run.partial=''
    if(data.model)current.source=workerName(current.executor||current.provider,data.model)
    run.reply=String(data.content||'')
    add(current.local?'tool':'bot',data.content,null,row,current)
  }
  if(event==='phase.changed'){
    run.label='第 '+data.round+' 轮 · '+data.phase+' · 新消息将排队'
    if(active)$('route').textContent=run.label
  }
  if(event==='model.unreported'){
    current.partial=true
    current.calls.push({source:workerName(current.executor||current.provider,data.model),failed:true})
  }
  if(event==='model.usage'){
    const source=data.model?workerName(current.executor||current.provider,data.model):current.source
    if(data.role!=='summarizer'&&(current.primaryChild||!data.agent?.startsWith('sub_')))current.source=source
    current.calls.push({source,reportedModel:!!data.reportedModel,role:data.role,input:data.input,output:data.output,cached:data.cached,ttft:data.ttft})
    current.requests++
    current.output=Number.isFinite(data.input)&&Number.isFinite(data.output)&&current.output!=null?current.output+data.output:null
    current.input+=data.input||0
    current.cached+=data.cached||0
    current.known&&=data.cached!=null&&Number.isFinite(data.input)
    current.ttft??=data.ttft
  }
  if(event==='approval.requested'){
    run.gate=data
    if(data.kind==='question')inlineQuestions.open(run)
    outbox.approval(true,row)
    if(active)showApproval(run)
  }
  if(event==='approval.resolved'&&run.gate?.id===data.id){
    inlineQuestions.resolve(run,data)
    run.gate=null
    outbox.approval(false,row)
    gateCard.close(run)
  }
})
// Only the signed-in user's display cache is shown before the project identity check.
async function previewHistory(row){
  await readDisplay(row)
  if(!row?.items.length||ready||session)return
  const fragment=document.createDocumentFragment()
  for(const item of row.items.slice(-4)){
    if(!item.text||!['user','bot','tool','error'].includes(item.kind))continue
    const node=document.createElement('div')
    node.className='msg '+item.kind
    if(item.kind==='bot')node.dataset.source=oldSource(row,item)
    if(['bot','user'].includes(item.kind))renderMarkdown(node,item.text,{excluded:true})
    else node.textContent=item.text
    fragment.append(node)
  }
  if(!fragment.childNodes.length)return
  $('messages').inert=true
  $('messages').replaceChildren(fragment)
  $('title').textContent=row.title
  $('project').textContent=info?workspaceLabel(row.workspace):'正在恢复…'
  $('route').textContent='正在恢复工作区与上下文…'
  document.body.classList.add('previewHistory')
  $('feed').scrollTop=$('feed').scrollHeight
}
async function init(){
  const saved=JSON.parse(privateHistory.getItem('lastView')||'[]')[0]
  const prior=prefs.startDefault?null:saved?historyRows.find(r=>r.id===saved.id&&r.workspace===saved.workspace):historyRows[0]
  const preview=previewHistory(prior)
  const data=prior?call('history',{name:'dialog-'+prior.id}):null
  history()
  const [engine,models,,record]=await Promise.all([window.engineInfo||call('info'),call('savedModels'),preview,data,projectInputs.init()])
  info=engine
  history()
  savedModels=models
  for(const model of savedModels)drafts[model.provider]??=model

  for(const [id,label] of Object.entries(labels))$('provider').add(new Option(label,id))
  await restoreView({prior,record})
  if(queuedChat){const next=queuedChat;queuedChat=null;await switchChat(next)}
  $('health').textContent='本地引擎就绪'
  $('health').parentNode.classList.add('ok')
  syncQuota()
}
init().catch(e=>{document.body.classList.remove('opening','previewHistory');$('health').textContent='启动失败';failed(e)})


for(const name of ['nav','activity']){
  const grip=$(name+'Resize'),pane=grip.parentElement,key=name+'Width',prop='--'+name+'-size'
  const sign=name==='nav'?1:-1
  function fit(value){
    pane.style.setProperty(prop,Math.min(name==='nav'?470:1200,Math.max(name==='nav'?182:298,value))+'px')
  }
  function save(){
    prefs[key]=pane.offsetWidth
    rememberPrefs()
  }
  if(Number.isFinite(prefs[key]))fit(prefs[key])
  new ResizeObserver(()=>grip.setAttribute('aria-valuenow',String(pane.offsetWidth))).observe(pane)
  let start,width
  grip.onpointerdown=e=>{
    if(e.button)return
    start=e.clientX;width=pane.offsetWidth
    grip.setPointerCapture(e.pointerId)
    grip.classList.add('dragging')
  }
  grip.onpointermove=e=>{if(grip.hasPointerCapture(e.pointerId))fit(width+sign*(e.clientX-start))}
  grip.onlostpointercapture=()=>{grip.classList.remove('dragging');save()}
  grip.ondblclick=()=>{pane.style.removeProperty(prop);delete prefs[key];rememberPrefs()}
  grip.onkeydown=e=>{
    if(!['ArrowLeft','ArrowRight'].includes(e.key))return
    e.preventDefault()
    fit(pane.offsetWidth+sign*(e.key==='ArrowRight'?16:-16))
    save()
  }
}
