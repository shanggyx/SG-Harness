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
  if(!row.items.length&&!historyRows.includes(row)&&value!=='[]'){
    row.draftOnly=true
    row.title=chatTitle('未发送的草稿',row)
    $('title').textContent=row.title
    persist()
  }
  $('draftState').textContent=value==='[]'?'':'保存中…'
  call('history',{name:'draft-'+row.id,value}).then(()=>{
    if(row===session&&row.draft===d)$('draftState').textContent=value==='[]'?'':'草稿已保存'
  },e=>{if(row===session){$('draftState').textContent='草稿保存失败';failed(e)}})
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
    $('draftState').textContent=draftValue(d)==='[]'?'':'草稿已保存'
    drawQueue()
  }finally{loadingDraft=false;composerHistory.reset()}
}
function restoreDraft(){
  const d=session.draft
  putDraft(d?.projectKey===projectKey?d:null)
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
  next.items.push({kind:'user',at:Date.now(),turn,text:prompt,attachments,hiddenTurn:!!(session.noHistory||prompt.startsWith('/')||(!attachments?.length&&folderIntent(prompt))),choice:{id:key,group}})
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
  actions.before(nav)
  nav.dataset.version=choice.id
  const back=actButton(nav,'上一个版本','ChevronLeft')
  back.disabled=pos<=0
  back.onclick=()=>switchVersion(item,-1)
  actElement(nav,'small','revCount',(pos+1)+' / '+options.length)
  const forward=actButton(nav,'下一个版本','ChevronRight')
  forward.disabled=pos>=options.length-1
  forward.onclick=()=>switchVersion(item,1)
}

if(typeof module!=='undefined')module.exports={uniqueTitle,nameKey,nameCode}
