'use strict'
// The storage UUID never changes. The public name hash changes on rename.
function tidyTitle(name){return String(name||'').replace(/\s+/g,' ').trim().slice(0,96)}
function nameKey(name){return tidyTitle(name).normalize('NFKC').trim().toLowerCase()}
function uniqueTitle(name,others){
  const base=tidyTitle(name)||'新会话'
  let result=base
  for(let n=2;others.has(nameKey(result));n++){
    const suffix=' ('+n+')'
    result=base.slice(0,96-suffix.length)+suffix
  }
  return result
}
function chatTitle(text,row){
  return uniqueTitle(text,new Set(historyRows.filter(x=>x!==row).map(x=>nameKey(x.title))))
}
// Local, deterministic titles. Never forward conversations to a title service.
function summarizeTitle(text){
  const line=String(text||'').slice(0,3000)
    .replace(/\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)/g,' ')
    .replace(/!\[[^\]]*\]\([^)]+\)/g,' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g,'$1')
    .replace(/(?:sg-harness-[\da-f-]{36}|sg-harness:\/\/\S+|sg-[a-f0-9]{8}(?:-[a-f0-9]{8}){2}|sk-[\w-]{8,})/gi,' ')
    .replace(/(?:api[_ -]?key|密码|密钥|token)\s*[=:：]\s*\S+/gi,'')
    .trim()
  const cmd=line.match(/^\/([a-z]+)\b\s*(.*)/i)
  if(cmd){
    const action=({diff:'查看 Git 变更',files:'浏览文件',find:'查找文本',locate:'定位符号',read:'读取文件',run:'运行命令',goal:'持续目标',compact:'压缩上下文',context:'查看上下文',memory:'管理记忆'})[cmd[1]]
    if(action)return tidyTitle(action+' '+cmd[2])
  }
  const parts=line.replace(/(?:^|\s)\d+(?:[、）)]|\.(?!\d))\s*/g,'\n').split(/[\r\n。！？；!?]+|[，,]\s*(?=(?:能不能|能否|麻烦|帮我|请你|请帮|我希望|我想要))/)
    .map(x=>x.replace(/^[\s#>*\-]+/,'').replace(/[*_\x60]{2,}/g,'').replace(/\x60/g,'')
      .replace(/^(?:你好|您好|Hi\b|Hello\b|请问|麻烦你|请你|能不能|能否|可不可以|我想要?|我希望|请|帮我|给我|帮忙|一下|please\b|can you\b|could you\b)[\s，,]*/i,'')
      .replace(/^(?:请|帮我|帮忙|给我|试着|尝试|先|一下|再|能不能|能否|可不可以|麻烦你)+/,'')
      .replace(/^(修复|优化|检查|查看|分析|实现|添加|增加|打开|解释|整理|总结)(?:一下|一个)/,'$1')
      .replace(/(?:好吗|一下|吧|呀|呢|啊|可以吗|吗)$/,'').trim())
    .filter(x=>x&&!/^(谢谢|好的?|继续|可以|在吗|hi|hello|thanks|不用工具[，, ]*简单打个招呼)$/i.test(x))
  const action=/^(?:修复|优化|增加|改进|添加|支持|实现|重构|新建|整理|检查|查看|分析|解释|对比|总结|打开|设计|排查|构建|开发|更新|解决|写|创建|fix\b|build\b|add\b|review\b|implement\b)/i
  // Reduce common problem reports to a topic, even when the first sentence
  // only gives background. Ignore commands and quoted code above.
  function topic(x){
    const slow=x.match(/^([^，,]{1,12}[，,])?([^，,]{2,16}?)(?:一直|还是|非常|特别|有点|太|很|巨)(?:慢|卡)/)
    if(slow&&!action.test(slow[2]))return '优化'+(slow[1]?.replace(/[，,]/,'')||'')+slow[2]+'速度'
    const fault=x.match(/^([^，,]{2,18}?)(?:一直|还是|经常|突然)?(无法启动|打不开|崩溃|闪退|报错|卡顿|无法登录|无响应)$/)
    if(fault&&!action.test(x))return '排查'+fault[1]+fault[2]
    return x
  }
  const tasks=[...new Set(parts.map(topic).filter(x=>action.test(x)))]
  let title=tasks[0]||parts[0]||''
  if(!tasks.length){
    title=title.replace(/^(?:为什么|为啥)(.+?)(?:怎么回事)?$/, '排查$1')
      .replace(/^(?:怎么|如何)(.+)$/, '$1方法')
      .replace(/^(?:能不能|可以)?(?:加个|加一个|新增一个)/,'添加')
  }
  if(tasks.length>1&&tasks[1]!==title&&(title+tasks[1]).length<=24)title+='、'+tasks[1]
  if(title.length>24){
    const first=title.split(/[，,；：]/)[0]
    if(first.length>=8)title=first
  }
  // Let the nav and header elide text for their actual width. A stored
  // ellipsis would still be there after the user widens the sidebar.
  return tidyTitle(title)
}
function autoTitle(row,prompt){
  if(row.renamed||row.parentId||(row.items.length&&!row.provisionalTitle&&row.title!=='新会话'))return
  const summary=summarizeTitle(prompt)
  const provisional=!summary||/^\s*\//.test(prompt)
  if(row.items.length&&provisional)return
  row.provisionalTitle=provisional
  row.title=chatTitle(summary||'日常对话',row)
  delete row.nameHash
  if(row===session)$('title').textContent=row.title
  if(historyRows.includes(row))refreshReferences()
}
function sessionIndex(rows){
  return JSON.stringify(rows.map(({items,...r})=>({...r,paged:true})))
}
async function nameCode(id,title){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(id+'\n'+title))
  const hex=Array.from(new Uint8Array(bytes).slice(0,12),x=>x.toString(16).padStart(2,'0')).join('')
  return 'sg-'+hex.match(/.{8}/g).join('-')
}
async function renameChat(row){
  if(!ready||running||switchingChat)return toast('请等待当前操作完成')
  const box=$('nameDialog'),field=$('chatName')
  field.value=row.title
  function validate(){
    const title=tidyTitle(field.value)
    const warning=!title?'请填写会话名称':chatTitle(title,row)!==title?'该名称已使用，请换一个名称':''
    $('nameWarning').textContent=warning
    $('saveName').disabled=!!warning
    nameCode(row.id,title).then(code=>{if(tidyTitle(field.value)===title)$('chatCode').textContent=code})
    return !warning
  }
  field.oninput=validate
  $('renameForm').onsubmit=async e=>{
    e.preventDefault()
    if(!validate()||switchingChat||!historyRows.includes(row))return
    const title=tidyTitle(field.value)
    switchingChat=true
    field.disabled=$('saveName').disabled=true
    try{
      const nameHash=await nameCode(row.id,title)
      const changed={...row,title,nameHash,renamed:true}
      const index=sessionIndex(historyRows.map(x=>x===row?changed:x))
      if(!await privateHistory.setItem('sessions',index,historyRows.filter(x=>!x.paged).map(displayPage)))return
      Object.assign(row,{title,nameHash,renamed:true})
      refreshReferences()
      if(session===row)$('title').textContent=title
      if(session.parentId===row.id&&$('backToParent'))$('backToParent').title=title
      history()
      box.close()
      toast('已重命名会话')
    }finally{switchingChat=false;field.disabled=false;validate()}
  }
  validate()
  box.showModal()
  field.select()
}
function hiddenData(row,key,value){
  Object.defineProperty(row,key,{value,writable:true,configurable:true})
}
let pendingEdit=null,loadingDraft=false
function currentDraft(){
  return {projectKey:session.projectKey,text:$('input').value,assets:queuedAssets.map(a=>({...a})),edit:pendingEdit,md:markdownEditor.open}
}
function draftValue(d){return JSON.stringify(d&&(d.text||d.assets?.length||d.edit)?[d]:[])}
function draftChanged(){
  if(loadingDraft||!ready||!session)return
  composerHistory.record()
  const row=session,d=currentDraft(),value=draftValue(d)
  if(value===draftValue(row.draft))return
  hiddenData(row,'draft',d)
  const page={name:'draft-'+row.id,value}
  if(composingFirstMessage(row)){
    page.project=projectInputs.edit(row,value==='[]'?null:d)
    previewInputTitle(row,d)
  }else if(!historyRows.includes(row)){
    // The initial send/schedule commits its input and session atomically.
    $('draftState').textContent=''
    return
  }
  $('draftState').textContent=value==='[]'?'':'保存中…'
  call('history',page).then(()=>{
    if(row===session&&row.draft===d)$('draftState').textContent=value==='[]'?'':'已保存'
  },e=>{
    if(row===session&&row.draft===d)$('draftState').textContent='保存失败'
    failed(e)
  })
}
function putDraft(d){
  loadingDraft=true
  try{
    pendingEdit=d?.edit||null
    $('input').value=d?.text||''
    window.queuedAssets=(d?.assets||[]).map(a=>({...a}))
    if(d&&typeof d.md==='boolean'&&d.md!==markdownEditor.open)$('mdToggle').click()
    $('revBar').hidden=!pendingEdit
    $('revTitle').textContent=pendingEdit?.retry?'重新生成 · 可切换模型':'编辑已发送的消息'
    $('draftState').textContent=draftValue(d)==='[]'?'':'已保存'
    drawQueue()
  }finally{loadingDraft=false;composerHistory.reset()}
}
function restoreDraft(){
  const d=session.draft
  const restored=d?.projectKey===projectKey?d:null
  putDraft(restored)
  previewInputTitle(session,restored,true)
}
function startEdit(item,retry){
  if(!ready||switchingChat||running||window.uploading)return toast('请等待当前操作完成')
  if(pendingEdit)return toast('请先发送或取消当前编辑')
  const users=session.items.filter(m=>m.turn===item.turn&&m.kind==='user')
  if(!users.length)return toast('未找到对应的原始提问')
  const original=users[0]
  const prior=currentDraft()
  const edit={turn:item.turn,retry,prior}
  const text=users.map(m=>m.text).join('\n')
  putDraft({text,assets:original.attachments||[],edit})
  draftChanged()
  focusComposer()
  if(!retry)referenceEditor.select(text.length,text.length)
}
function cancelEdit(){
  if(!pendingEdit||switchingChat)return
  putDraft(pendingEdit.prior)
  draftChanged()
  focusComposer()
}
function snapshot(row){
  return structuredClone({items:row.items,entries:row.journal,stats:row.stats,focus:row.focus,
    noHistory:row.noHistory,compactThrough:row.compactThrough,projectKey:row.projectKey})
}
function priorVersion(row,turn){
  const i=row.items.findIndex(m=>m.kind==='user'&&m.turn===turn)
  if(i<0||row.items[i].excluded||row.projectKey!==projectKey)throw Error('原消息不在当前项目中')
  const later=new Set(row.items.slice(i).map(m=>m.turn))
  const pos=row.journal.findIndex(t=>later.has(t.turn))
  const entries=row.journal.slice(0,pos<0?row.journal.length:pos)
  return {items:row.items.slice(0,i),entries,focus:row.focus,noHistory:row.noHistory,
    compactThrough:Math.min(row.compactThrough||0,entries.length),projectKey:row.projectKey}
}
function choiceOf(row,item){
  return row.items.find(m=>m.turn===item.turn&&m.kind==='user')?.choice
}
async function commitVersion(next,archive,save,take,switches,draft){
  const {entries,...fields}=next
  const row={...session,...fields,switches,stats:next.stats}
  const rows=historyRows.map(r=>r===session?row:r)
  const payload={id:row.id,save,take,snapshot:JSON.stringify([archive]),
    journal:JSON.stringify([{key:projectKey,entries}]),draft:draftValue(draft)}
  if(!await privateHistory.setItem('sessions',sessionIndex(rows),[displayPage(row)],null,undefined,payload))return false
  Object.assign(session,row)
  if(session.waiting?.length)session.queueHold='对话版本已变化，请确认后继续'
  session.journal=entries
  hiddenData(session,'draft',draft)
  reset(session,true)
  return true
}
async function createVersion(next,turn,prompt,attachments){
  const archive=snapshot(session)
  const root=archive.items.find(m=>m.kind==='user'&&m.turn===pendingEdit.turn)
  root.choice??={group:crypto.randomUUID(),id:crypto.randomUUID()}
  const {id,group}=root.choice
  const key=crypto.randomUUID(),switches={...session.switches}
  switches[group]=[...(switches[group]||[id]),key]
  next.items.push({kind:'user',at:Date.now(),turn,text:prompt,attachments,hiddenTurn:!!(session.noHistory||prompt.startsWith('/')||(!attachments?.length&&localIntent(prompt))),choice:{id:key,group}})
  return commitVersion(next,archive,id,null,switches,pendingEdit.prior)
}
async function switchVersion(item,direction){
  if(!ready||switchingChat||running||window.uploading)return toast('请等待当前操作完成')
  if(pendingEdit)return toast('请先发送或取消当前编辑')
  const {group,id}=choiceOf(session,item)
  const options=session.switches[group],take=options[options.indexOf(id)+direction]
  if(!take)return
  switchingChat=true
  $('input').disabled=true
  try{
    const value=await call('history',{name:'version-'+session.id+'-'+take})
    const next=JSON.parse(value||'[]')[0]
    if(!next||next.projectKey!==projectKey)throw Error('无法读取该项目的版本')
    if(await commitVersion(next,snapshot(session),id,take,session.switches,currentDraft())){
      const anchor=Array.from($('messages').querySelectorAll('[data-version]')).find(n=>n.dataset.version===take)
      anchor?.scrollIntoView({block:'center'})
    }
  }finally{switchingChat=false;$('input').disabled=false}
}
function revisionButtons(actions,item,control){
  const user=session.items.find(m=>m.turn===item.turn&&m.kind==='user')
  if(!user)return
  if(item.kind==='user')control('编辑并重新发送','Pencil').onclick=()=>startEdit(item,false)
  else control('重新生成 · 可切换模型','RefreshCw').onclick=()=>startEdit(item,true)
  const choice=user.choice
  const options=choice&&session.switches?.[choice.group]
  if(!options||options.length<2)return
  const pos=options.indexOf(choice.id)
  const nav=actElement(actions.parentElement,'span','messageVersions')
  nav.dataset.version=choice.id
  const back=actButton(nav,'上一个版本','ChevronLeft')
  back.disabled=pos<=0
  back.onclick=()=>switchVersion(item,-1)
  actElement(nav,'small','revCount',(pos+1)+' / '+options.length)
  const forward=actButton(nav,'下一个版本','ChevronRight')
  forward.disabled=pos>=options.length-1
  forward.onclick=()=>switchVersion(item,1)
}

if(typeof module!=='undefined')module.exports={summarizeTitle,uniqueTitle,nameKey,nameCode}
