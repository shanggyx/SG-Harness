'use strict'
const $=id=>document.getElementById(id)
const call=window.desk.call
lucide.createIcons()
const labels={router:"Agent Router · 自动委派",configured:'项目 API',api:'自定义 API',local:'本地模型',codex:'ChatGPT · Codex',agy:'Gemini · Antigravity',gemini:'Gemini CLI',cursor:'Cursor CLI',t3:'Cursor · T3 Code',github:'GitHub Copilot',pi:'Pi',opencode:'OpenCode',offline:'本地工具'}
const states={local:'本地完成',completed_passed:'验证通过',completed_failed_acceptance:'验收失败',completed_unverified:'未独立验收',completed_needs_human:'待检查',sent:'已派发',paused:'已暂停',error:'执行失败'}
const modes={fast:'快速',balanced:'均衡',thorough:'深入'}
const intents={build:'新建',iterate:'迭代',migration:'迁移',debug:'排错',inspect:'只读审查',explain:'解释',unclear:'待明确'}
const api=p=>['configured','api','local'].includes(p)
let info,workspace,projectKey,files=[],pending,conn={provider:'router'},readonly=false,permission='default',running=false,ready=false,preview=false
let historyRows=JSON.parse(privateHistory.getItem('sessions')||'[]'),session,stream,started,timer,routeTimer,current,gateId,revision,crlf
const knownTitles=new Set()
for(const row of historyRows){
  row.title=uniqueTitle(row.title,knownTitles)
  knownTitles.add(nameKey(row.title))
}
const drafts={}
const prefs=JSON.parse(privateHistory.getItem('preferences')||'[]')[0]||{}
let turnInput=[],turnReply=''
async function readDisplay(row){
  if(!row||row.items)return
  if(!row.paged)throw Error('缺少会话记录')
  const [page,draft]=await Promise.all(['display-','draft-'].map(prefix=>call('history',{name:prefix+row.id})))
  hiddenData(row,'draft',JSON.parse(draft||'[]')[0])
  if(!page)throw Error('会话显示缓存不可用')
  row.items=JSON.parse(page)
}
async function readJournal(row){
  if(!row)return
  await readDisplay(row)
  if(row.journal)return
  const same=row.projectKey===projectKey
  const record=same?JSON.parse(await call('history',{name:'dialog-'+row.id})||'[]')[0]:null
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
function saveJournal(){
  if(!session.journal)return
  const name='dialog-'+session.id
  let value=JSON.stringify([{key:session.projectKey,entries:session.journal}])
  while(value.length>14500000&&session.journal.length>2){
    const drop=session.journal.findIndex((t,i)=>i>0&&i<session.journal.length-1&&t.keep!=='pin')
    if(drop<0)throw Error('会话存档已满，请开启新会话')
    session.journal.splice(drop,1)
    if(session.compactThrough>drop)session.compactThrough--
    value=JSON.stringify([{key:session.projectKey,entries:session.journal}])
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
  const host=document.querySelector('dialog:modal')||document.body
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
  if(running)return outbox.preview(row).catch(failed)
  if(outbox.peek)outbox.closePeek()
  if(!ready||switchingChat){queuedChat=row;return}
  if(row===session||!historyRows.includes(row))return
  switchingChat=true
  const loading=setTimeout(()=>document.body.classList.add('switchWait'),85)
  const previous=workspace
  $('feed').setAttribute('aria-busy','true')
  for(const b of $('history').querySelectorAll('[data-id]'))if(b.dataset.id===row.id)b.classList.add('pending')
  for(const node of document.querySelectorAll('main,nav>button,.foot'))node.inert=true
  try{
    // Never change workspaces until the encrypted records have been read.
    await readDisplay(row)
    if(row.projectKey===projectKey)await readJournal(row)
    const same=row.workspace===workspace&&await call('workspaceIdentity')
    if(!same||same.workspace!==workspace||same.projectKey!==projectKey)await load(row.workspace)
    if(!row.journal)await readJournal(row)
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
function persist(){
  if(!session.items.length&&!session.draftOnly)return
  historyRows=[session,...historyRows.filter(r=>r.id!==session.id)]
  try{
    const changed=historyRows.filter(row=>row===session||!row.paged)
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
  // Older displays recorded only a run start. Never turn a reload into a new message time.
  const turn=item.turn
  const fallback=!item.at&&turn&&!item.steer&&(
    session.journal?.find(t=>t.turn===turn)?.run?.at||
    session.items.find(t=>t.kind==='activity'&&t.turn===turn)?.start)
  const at=item.at||fallback
  if(!Number.isFinite(at))return
  const date=new Date(at)
  if(!Number.isFinite(date.getTime()))return
  const sameDay=date.toDateString()===new Date().toDateString()
  const full=date.toLocaleString('zh-CN',{hour12:false})
  const clock=date.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})
  const stamp=actElement(parent,'time','messageTime')
  stamp.dateTime=date.toISOString()
  stamp.textContent=(fallback?'任务 ':'')+(sameDay?'':date.toLocaleDateString('zh-CN')+' ')+clock
  stamp.title=(fallback?'旧消息 · 任务开始于 ':item.kind==='user'?'发送于 ':'收到于 ')+full
  stamp.setAttribute('aria-label',stamp.title)
}
function messageActions(div,item,raw){
  if(!item||!item.text)return
  const meta=actElement(div,'span','messageMeta')
  messageTime(meta,item)
  const actions=actElement(meta,'span','messageActions')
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
  if(['bot','user'].includes(item.kind)&&item.turn&&!item.old&&!item.excluded){
    revisionButtons(actions,item,control)
    control('分支到新聊天','GitBranch').onclick=()=>branchAt(item).catch(failed)
  }
}
function show(kind,text,source,attachments,target,item){
  $('welcome').hidden=true
  const div=document.createElement('div')
  div.className='msg '+kind
  if(kind==='bot')div.dataset.source=source||'助手'
  if(kind==='bot'&&item?.turn&&item.turn===current?.turn&&current.goal)div.dataset.goalTurn=item.turn
  if(kind==='bot'||(kind==='user'&&!text.trimStart().startsWith('/')))renderMarkdown(div,text,item)
  else div.textContent=text
  if(attachments?.length)renderAssets(div,attachments)
  messageActions(div,item,text)
  const host=target||$('messages')
  host.append(div)
  if(!target)$('feed').scrollTop=$('feed').scrollHeight
  return div
}
function add(kind,text,attachments){
  const source=kind==='bot'?current?.source:undefined
  if(current?.goal&&kind==='bot'){
    // Keep the original prompt and timeline in the bounded display page.
    // Previous iterations have their own board jobs and handoff summaries.
    const recent=session.items.filter(m=>m.turn===current.turn&&m.kind==='bot')
    if(recent.length>=2){
      session.items.splice(session.items.indexOf(recent[0]),1)
      $('messages').querySelector('[data-goal-turn="'+current.turn+'"]')?.remove()
    }
  }
  session.items.push({kind,at:Date.now(),attachments,text:String(text).slice(kind==='user'?-50000:-40000),source,turn:current?.turn,hiddenTurn:current?.hiddenTurn})
  while(session.items.length>80)session.items.shift()
  return show(kind,text,source,attachments,null,session.items.at(-1))
}
// Parse visible Markdown first. Keep the full chat in the journal and prepend
// earlier display batches without losing the scroll anchor.
function paintRecent(){
  const items=session.items.slice(),feed=$('feed'),messages=$('messages')
  let end=items.length
  function prepend(){
    const old=feed.scrollHeight
    const frag=document.createDocumentFragment()
    const start=Math.max(0,end-12)
    $('earlier')?.remove()
    if(start){
      const more=document.createElement('button')
      more.id='earlier'
      more.textContent='查看更早的消息 · 还有 '+start+' 条'
      more.onclick=prepend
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
  prepend()
}
function reset(row,restoring=false){
  outbox.closePeek()
  closeActivity()
  commands.close()
  $('goalProgress').hidden=true
  if(!restoring&&permission==='full')permission='default'
  session=row||{id:crypto.randomUUID(),workspace,title:'新会话',items:[],noHistory:prefs.defaultCarry===false}
  if(!session.journal)Object.defineProperty(session,'journal',{value:eligibleTurns(session),writable:true,configurable:true})
  if(session.projectKey&&session.projectKey!==projectKey){
    session.items.forEach(m=>m.excluded=true)
    session.journal=[]
    delete session.draft
    delete session.switches
    delete session.focus
    delete session.compactThrough
  }
  session.projectKey=projectKey
  $('title').textContent=session.title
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
  document.body.classList.remove('opening')
  paintRecent()
  outbox.restore()
  rememberView()
  history()
  metrics(session.stats)
  update()
  focusComposer()
}
function duration(n){return n==null?'—':n<1000?Math.round(n)+' ms':(n/1000).toFixed(2)+' s'}
function metrics(m){
  const check=m&&session?.items.find(x=>x.kind==='activity'&&x.turn===m.turn)?.numeric
  $('status').textContent=check||(m?states[m.status]||'执行中':'等待任务')
  $('time').textContent=duration(m?.ms)
  const first=m?.firstReply??m?.ttft
  $('ttft').textContent=first!=null?duration(first):!m?'等待任务':m.local?'本地操作':!m.status?'等待回复':m.status==='sent'?'外部派发':'未记录'
  $('ttft').title=m?.firstReply!=null?(m.firstStream?'从发送到首段可见文本':'从发送到首条完整回复，客户端未回传流式文本'):
    first!=null?'供应商上报的首个 Token 延迟':'没有可用的首段文本计时，不使用执行总耗时估算'
  $('cache').textContent=m?.known&&m.input?(100*m.cached/m.input).toFixed(2)+'%':'—'
}
const explorer=setupExplorer()
async function load(path){
  const view=await call(path?'open':'files',{path})
  if(workspace!==view.workspace||projectKey!==view.projectKey){
    explorer.reset()
    preview=false
    $('preview').lastChild.textContent='预览'
    $('search').value=''
  }
  projectKey=view.projectKey
  workspace=view.workspace
  files=view.files
  updateReplyImages()
  pending=view.pending
  $("continue").dataset.routed=view.routed?"1":""
  $('resume').hidden=!pending
  $('project').textContent=workspace.split(/[\\/]/).pop()||workspace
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
$('new').onclick=()=>{if(ready&&!running&&!switchingChat)reset()}
$('folder').onclick=async()=>{
  if(!ready||running||switchingChat)return
  const path=await call('pick',{defaultPath:prefs.defaultWorkspace})
  if(path){await load(path);reset()}
}
$('add').onclick=()=>edit()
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
  $('key').value=previous.key||''
  $('url').value=previous.url||(id==='local'?'http://127.0.0.1:11434/v1':'https://api.openai.com/v1')
  $('model').value=previous.model||''
  let desc={
    router:'自动委派按任务、额度和可用性选择。指定账号后仅使用该账号，不会自动改派。开启接续时，所选账号也会收到当前会话最近的问答。多阶段协作请打开侧栏 Agent Router。',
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
  if(!ready||running)return
  if(conn.provider!=='router')drafts[conn.provider]=conn
  $('provider').value=conn.provider
  $('routerPin').replaceChildren(new Option(conn.pin?conn.model:'自动委派',conn.pin||'auto'))
  if(lastView)pinChoices(lastView)
  call('accounts').then(pinChoices).catch(failed)
  setup()
}
$('url').oninput=()=>{$('key').value=''}
$('provider').onchange=setup
$('login').onclick=async()=>toast(await call('login',{provider:$('provider').value}))
$('options').onsubmit=e=>{
  e.preventDefault()
  const provider=$('provider').value
  if(readonly&&(provider==='t3'||(provider==='github'&&info.clients.github!=='pi')))
    return toast('当前连接没有已验证的只读模式，请切换客户端或先调整权限')
  const nativeID=cliModels.includes(provider)?$('nativeModel').value.trim():''
  if(nativeID&&!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,99}$/.test(nativeID))return toast('请检查客户端模型 ID')
  if(permission==='full'&&(provider!==conn.provider||nativeID!==(conn.model||'')))permission='default'
  const pinned=$('routerPin').selectedOptions[0]
  if(provider==='router'&&pinned?.disabled)return toast('指定账号不可用，请先解锁或切换账号')
  conn={provider}
  if(provider==='router'&&pinned&&pinned.value!=='auto')Object.assign(conn,{pin:pinned.value,model:pinned.dataset.label||pinned.text})
  if(nativeID)conn.model=nativeID
  if(cliModels.includes(provider))drafts[provider]=conn
  if(['api','local'].includes(provider)){
    Object.assign(conn,{url:$('url').value.trim(),key:$('key').value.trim(),model:$('model').value.trim()})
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
    p==='offline'?'本地浏览和搜索，执行 /run 前要求审批。':
    p==='router'?'按选中账号的客户端策略执行，API 工具按需审批。':'使用所选客户端自己的权限和审批设置。'
  $('fullHint').textContent=codex?'允许 Codex 访问工作区外的文件、运行命令和联网。仅用于可信任务。':'仅直连 ChatGPT · Codex 支持此档，其他客户端不自动提权。'
  const canRead=p!=='t3'&&(p!=='github'||info.clients.github==='pi')
  $('readHint').textContent=!canRead?'此客户端没有已验证的只读模式。':codex?'使用 Codex 只读沙箱，可查看项目，不能写入。':'只使用只读工具或客户端的审阅模式，禁止 /run。'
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
  if(running)return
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
function update(){
  referenceEditor.sync()
  markdownEditor.refresh()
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
  const prompt=$('input').value.trim()
  $('send').disabled=!ready||window.uploading||(!prompt&&!queuedAssets.length)
  $('scheduleMessage').disabled=!ready||window.uploading||!!pendingEdit
  const later=running||outbox.queued
  if($('send').classList.contains('sendLater')!==later){
    $('send').classList.toggle('sendLater',later)
    $('send').replaceChildren(lucide.createElement(later?lucide.icons.ListPlus:lucide.icons.ArrowUp))
  }
  markdownEditor.hint()
  if(later)$('sendHint').textContent=$('sendHint').textContent.replace('发送','排队')
  $('send').title=later?'加入待发队列':!prompt&&queuedAssets.length?'发送并分析附件':'发送任务'
  $('input').rows=Math.max(3,Math.min(9,$('input').value.split('\n').length))
  clearTimeout(routeTimer)
  if(running)return
  if(!queuedAssets.length&&folderIntent(prompt)){
    $('route').textContent='本机目录搜索 · 不调用模型'
    $('route').title='按目录名或路径查询，重名时手动选择'
    return
  }
  if(!prompt||prompt.startsWith('/')){
    $('route').title=''
    $('route').textContent=prompt.startsWith('/goal ')?'持续目标 · '+(conn.pin?conn.model:'Agent Router'):'工作区 · '+$('project').textContent
    return
  }
  routeTimer=setTimeout(async()=>{
    const result=await call('plan',{prompt,attachments:queuedAssets.length>0,mode:$('mode').value,readonly,provider:p,permission})
    if($('input').value.trim()===prompt&&!running){
      $('route').textContent=(result.chat?'对话':intents[result.intent])+' · '+(api(p)?modes[result.mode]:conn.pin?conn.model:labels[p])+(turns?' · 历史约 '+planHistory(prompt).used.toLocaleString()+' Token':'')
      $('route').title=result.chat?'当前请求按对话处理，API 不调用项目工具。':result.intent_evidence+' · '+result.reason
    }
  },160)
}
$('revCancel').onclick=cancelEdit
$('revModel').onclick=()=>$('models').click()
$('input').oninput=()=>{update();draftChanged()}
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
  for(const id of ['goals','router','profile','quota','releases','mode','readonly','models','settings','preview','reload','continue','archive','folder','diff','new','add'])$(id).disabled=value
  update()
}
async function submit(prompt,resume=false,ticket=null,goalRun=null,queued=null){
  commands.close()
  if(!ready||switchingChat||window.uploading||openingGoal&&!goalRun)return
  const assets=queued?queued.assets:queuedAssets
  if(!queued&&!ticket&&!resume&&!goalRun&&(running||outbox.queued&&!pendingEdit)&&!(current?.goal&&running&&prompt==='/goal pause'))return outbox.enqueue(prompt)
  if(!prompt&&assets.length)prompt='请只分析本轮附件，概括主要内容和关键发现，不使用工具。'
  if(!prompt)return
  if(assets.length&&(ticket||resume||prompt.startsWith('/')))return toast('附件请随普通消息单独发送，或先移除附件')
  if(session.projectKey!==projectKey)return toast('项目目录已变化，请重新打开项目。')
  if(!ticket&&!resume&&/^\/goal(?:\s|$)/.test(prompt))return goalCommand(prompt)
  if(running)return
  if(!resume&&!ticket&&/^\/(context|compact)(?:\s|$)/.test(prompt))return handleContextCommand(prompt)
  const folder=!goalRun&&!ticket&&!resume&&!assets.length&&folderIntent(prompt)
  if(pendingEdit&&(ticket||resume||!session.items.some(m=>m.turn===pendingEdit.turn)))return toast('请先取消当前编辑')
  if(folder&&!pendingEdit)return runFolder(prompt,folder)
  const local=!!folder||prompt.startsWith('/')&&!resume&&!ticket
  const provider=ticket||goalRun?'router':conn.provider
  if(!local&&!ticket&&provider==='router'&&conn.pin){
    const row=lastView?.rows[conn.pin]
    if(row?.locked){
      $('quota').click()
      return toast('请先解锁指定账号 · '+row.name)
    }
  }
  if(!local&&provider==='offline')return $('models').click()
  if(!local&&!ticket&&((provider==='api'&&!conn.key&&needsApiKey(conn.url))||(['api','local'].includes(provider)&&!conn.url))){
    $('models').click();return toast('请补全连接信息。API Key 仅在本次运行期间使用。')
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
    try{assetInputs=await prepareAssets(attachments)}
    catch(e){failed(e);return}
    finally{window.uploading=false;setBusy(false)}
  }
  if(!session.items.length&&!session.renamed){
    session.title=chatTitle(prompt.slice(0,34),session)
    $('title').textContent=session.title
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
  delete session.draftOnly
  turnInput=[prompt]
  turnReply=''
  const context=view?.messages||[]
  current={provider,goal:goalRun?.id,source:workerName(provider,provider==='configured'?info.model:conn.model),
    at:Date.now(),autoDispatch:provider==='router'&&!ticket&&!conn.pin,contextTurns:session.noHistory?0:view?.total||0,historyRaw:session.noHistory?0:view?.raw||0,historyTokens:view?.used||0,compressed:view?.compressed||0,turn,hiddenTurn:!!(session.noHistory||local||resume||ticket),
    calls:[],input:0,output:0,requests:0,cached:0,known:true,local,steer:!local&&!goalRun&&(api(provider)||provider==='router')}
  if(!revision)add('user',resume?'续跑 · '+prompt:original,attachments)
  if(queued)outbox.remove(queued)
  if(attachments&&!revision&&!queued)resetAssets()
  if(local)session.items.at(-1).local=true
  $('goalProgress').hidden=true
  beginActivity(view)
  persist()
  if(!revision&&!queued)clearSentDraft()
  setBusy(true)
  $('route').textContent=local?'本地执行':labels[provider]+' · 正在处理…'
  started=performance.now()
  timer=setInterval(()=>{current.ms=performance.now()-started;metrics(current);actRefresh(liveActivity,true)},250)
  try{
    await call('start',ticket?{provider:'router',ticket}:{
      ...(local?{provider:'offline'}:goalRun?{provider:'router',pin:conn.pin||'auto',goalRun}:conn),prompt,context,readonly,assetInputs,
      autoDispatch:!local&&provider==='router',permission:(local||goalRun)&&permission==='full'?'default':permission,
      mode:$('mode').value,resume
    })
  }catch(e){finish({error:e.message,status:'error'})}
}
async function finish(data){
  endActivity(data)
  clearInterval(timer)
  if(stream){stream.remove();stream=null}
  if(data.error)add('error',data.error)
  if(!current.hiddenTurn&&(current.goal&&data.status==='paused'||['completed_passed','completed_unverified','completed_failed_acceptance','completed_needs_human'].includes(data.status))){
    const reply=session.items.findLast(m=>m.turn===current.turn&&m.kind==='bot')
    if(reply&&reply.text.trim()&&session.projectKey===projectKey){
      reply.finalReply=true
      session.journal.push({user:turnInput.join('\n'),assistant:turnReply||reply.text,turn:current.turn,run:turnRun({...current,ms:data.ms??current.ms})})
      try{await saveJournal()}catch(e){failed(e)}
    }
  }
  session.stats={...current,ms:data.ms,status:data.status}
  if(!current.local){
    session.stats.ms??=Math.round(performance.now()-started)
    const runs=JSON.parse(privateHistory.getItem('runs')||'[]')
    privateHistory.setItem('runs',JSON.stringify([...runs,session.stats].slice(-200)))
  }
  metrics(session.stats)
  await outbox.finish(data)
  persist()
  if(current.goal)$('goalAction').textContent='查看目标'
  try{await load()}catch(e){
    if(session.waiting?.length)session.queueHold='刷新项目失败，请检查后继续'
    failed(e)
  }finally{setBusy(false)}
  if(!outbox.peek&&!document.querySelector('dialog[open]'))focusComposer()
  outbox.pump()
}
window.desk.listen(({event,data})=>{
  if(event==='notice.open')return outbox.open(data.id)
  if(event==='smoke.notice')return
  if(event==='agent.steered')outbox.accepted(data.message)
  if(event==='quit.request'){
    consent('结束正在执行的任务？','退出会中断当前工作。未保存的内容可能丢失。','结束并退出').then(yes=>{if(yes)call('quit')})
    return
  }
  if(event==='fatal'){
    if(liveActivity){endActivity({status:'error'});clearInterval(timer);persist();setBusy(false)}
    ready=false
    $('health').textContent=data.error
    $('health').parentNode.classList.remove('ok')
    update()
    return
  }
  if(event==='upgrade.progress'){
    $('updateProgress').value=data.percent
    $('updateStatus').textContent=data.percent===100?'正在核验安装包…':'下载进度 '+data.percent+'%'
    return
  }
  recordActivity(event,data)
  if(event==='done')return finish(data)
  if(event==='stage.start'&&['t3','cursor'].includes(data.provider)){current.known=false;current.partial=true}
  if(event==='stage.start'){
    current.source=workerName(data.provider,data.model)
    current.executor=data.provider
    current.primaryChild=!!data.primaryChild
    current.stages=(current.stages||0)+1
  }
  if(!current.primaryChild&&data.agent?.startsWith('sub_')&&['agent.message','agent.delta'].includes(event))return
  if(!current.local&&current.firstReply==null&&['agent.delta','agent.message'].includes(event)&&data.content?.trim()){
    current.firstReply=Math.max(0,Math.round(performance.now()-started))
    current.firstStream=event==='agent.delta'
    metrics(current)
  }
  if(event==='goal.progress'){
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
    stream??=show('bot','',current.source)
    stream.raw=(stream.raw||'')+data.content
    if(!stream.frame){
      const target=stream
      target.frame=requestAnimationFrame(()=>{
        target.frame=null
        if(target.isConnected)renderMarkdown(target,target.raw)
      })
    }
    $('feed').scrollTop=$('feed').scrollHeight
  }
  if(event==='agent.message'){
    stream?.remove()
    stream=null
    if(data.model)current.source=workerName(current.executor||current.provider,data.model)
    turnReply=String(data.content||'')
    add(current.local?'tool':'bot',data.content)
  }
  if(event==='phase.changed')$('route').textContent='第 '+data.round+' 轮 · '+data.phase+' · 新消息将排队'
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
    outbox.approval(true)
    gateId=data.id
    $('reason').textContent='确认操作 · '+data.reason
    $('command').textContent=data.command
    $('gate').showModal()
  }
  if(event==='approval.resolved'){outbox.approval(false);$('gate').close()}
})
$('allow').onclick=()=>call('approve',{id:gateId,allow:true})
$('deny').onclick=()=>call('approve',{id:gateId,allow:false})
$('gate').oncancel=e=>{e.preventDefault();$('deny').click()}
async function init(){
  history()
  info=await (window.engineInfo||call('info'))

  for(const [id,label] of Object.entries(labels))$('provider').add(new Option(label,id))
  await restoreView()
  if(queuedChat){const next=queuedChat;queuedChat=null;await switchChat(next)}
  $('health').textContent='本地引擎就绪'
  $('health').parentNode.classList.add('ok')
}
init().catch(e=>{document.body.classList.remove('opening');$('health').textContent='启动失败';failed(e)})

