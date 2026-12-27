'use strict'
function rememberPrefs(){
  privateHistory.setItem('preferences',JSON.stringify([prefs]))
  document.body.style.setProperty('--chat-size',(prefs.fontSize||15)+'px')
  markdownEditor.hint()
}
function rememberFocus(){
  session.focus=$('memFocus').value.trim().slice(0,640)
  rememberView()
  if(session.items.length)persist()
}
function switchPage(page){
  $('addModel').hidden=page!=='models'
  for(const b of document.querySelectorAll('[data-page]')){
    b.setAttribute('aria-current',b.dataset.page===page?'page':'false')
    if(b.dataset.page===page)$('prefsTitle').textContent=b.textContent
  }
  for(const pane of document.querySelectorAll('[data-pane]'))pane.hidden=pane.dataset.pane!==page
  $('config').classList.toggle('withContext',page==='memory')
  $('prefsScroll').scrollTop=0
  $('briefBudget').textContent='历史预算约 '+(prefs.budget||12288).toLocaleString()+' Token'
  $('briefModel').textContent=workerName(conn.provider,conn.model)
  clearAccount()
  if(page==='account')accountPage().catch(failed)
  if(page==='storage')refreshStorage().catch(failed)
  if(page==='notes'){
    $('notesProject').textContent=workspace
    $('notesEnabled').checked=prefs.notesEnabled!==false
    showLearnedNotes()
    $('personalNote').value=prefs.personalNote||''
    $('projectNote').value=prefs.projectNotes?.[projectKey]||''
    $('notesStatus').textContent=''
  }
  if(page==='memory')updateHistoryPanel()
}
function openSettings(page){
  if(!ready||switchingChat)return
  setupConnection()
  $('desktopAlerts').checked=prefs.desktopAlerts!==false
  $('sendKey').value=prefs.sendKey||'enter'
  $('fontSize').value=prefs.fontSize||15
  $('defaultCarry').checked=prefs.defaultCarry!==false
  $('historyLimit').value=prefs.budget||12288
  $('memFocus').value=session.focus||''
  $('memFind').value=''
  resetContextUI()
  $('prefsAvatar').textContent=$('initial').textContent
  $('prefsName').textContent=profile.name
  $('activePath').textContent=workspace
  switchPage(page)
  $('config').showModal()
}
function compactSession(focus){
  if(session.noHistory)return toast('请先开启接续对话')
  if(focus!==undefined)session.focus=focus.slice(0,640).trim()
  session.compactThrough=Math.max(0,session.journal.length-2)
  rememberView()
  if(session.items.length)persist()
  update()
  updateHistoryPanel()
  toast(planHistory($('input').value.trim()).keptShorter?'原文比摘要更精简，本轮继续使用原文。':session.compactThrough?'已压缩早期 '+session.compactThrough+' 轮，原文保留在本机。':'已保留近期问答，当前没有更早的内容。')
}
function handleContextCommand(prompt){
  if(pendingEdit)return toast('请先取消编辑，再运行上下文命令')
  clearSentDraft()
  update()
  if(prompt==='/context')return openSettings('memory')
  if(prompt.startsWith('/compact'))return compactSession(prompt.slice(8).trim()||undefined)
  toast('使用 /context 或 /compact [保留重点]')
}
function renderReleases(){
  const version='v'+harnessReleases[0].version
  $('brandVersion').textContent=harnessReleases[0].version
  $('releaseTag').textContent=version
  $('installedBuild').textContent='SG Harness  '+version
  const el=(root,tag,text,cls)=>{
    const node=document.createElement(tag)
    if(cls)node.className=cls
    if(text)node.textContent=text
    root.append(node)
    return node
  }
  for(const [i,r] of harnessReleases.entries()){
    const block=el($('releaseList'),'section',null,'releaseItem')
    const head=el(block,'div',null,'row')
    el(head,'b','v'+r.version)
    if(!i)el(head,'small','当前版本')
    el(block,'h3',r.title)
    for(const [title,lines] of [['新增功能',r.features],['问题修复',r.fixes]]){
      el(block,'h4',title)
      const ul=el(block,'ul')
      for(const line of lines)el(ul,'li',line)
    }
  }
}
$('settings').onclick=()=>openSettings('general')
$('models').onclick=()=>openSettings('models')
$('releases').onclick=()=>openSettings('releases')
$('contextGauge').onclick=()=>openSettings('memory')
for(const b of document.querySelectorAll('[data-go],[data-page]'))b.onclick=()=>switchPage(b.dataset.page||b.dataset.go)
for(const b of document.querySelectorAll('#config [data-action]'))b.onclick=()=>{
  $(b.dataset.action).click()
}
$('desktopAlerts').onchange=e=>{prefs.desktopAlerts=e.target.checked;rememberPrefs()}
$('sendKey').onchange=e=>{prefs.sendKey=e.target.value;rememberPrefs()}
$('fontSize').onchange=e=>{prefs.fontSize=Number(e.target.value);rememberPrefs()}
$('defaultCarry').onchange=e=>{prefs.defaultCarry=e.target.checked;rememberPrefs()}
$('carryNow').onchange=()=>{$('continuity').click();updateHistoryPanel()}
$('historyLimit').onchange=e=>{prefs.budget=Number(e.target.value);rememberPrefs();updateHistoryPanel();update()}
$('saveFocus').onclick=()=>{rememberFocus();updateHistoryPanel();toast('已为当前会话保存重点')}
$('memFind').oninput=()=>showMatches()
$('ctxFilter').onchange=()=>showMatches()
$('compactNow').onclick=()=>compactSession($('memFocus').value)
$('autoMemory').onclick=()=>{delete session.compactThrough;persist();updateHistoryPanel();update()}
$('config').addEventListener('close',()=>{
  resetContextUI()
  $('memPreview').textContent=''
  $('memHits').replaceChildren()
  $('key').value=''
})
renderReleases()
rememberPrefs()

let offeredVersion,sgOffer,sgChecking=false,sgInstalling=false
$('autoUpdate').checked=prefs.autoUpdate!==false
$('autoUpdate').onchange=()=>{
  prefs.autoUpdate=$('autoUpdate').checked
  rememberPrefs()
  if(!prefs.autoUpdate)$('updateStatus').textContent='已关闭自动检查，可随时手动检查'
  updateSchedule.start()
}
async function checkBuild(manual=false){
  if(sgChecking||sgInstalling||(!manual&&(!ready||!$('autoUpdate').checked)))return
  sgChecking=$('checkUpdate').disabled=true
  $('updateStatus').textContent='正在检查 GitHub Releases…'
  $('fullUpdate').hidden=$('installUpdate').hidden=true
  try{
    sgOffer=await call('checkUpdates')
    offeredVersion=sgOffer?.version
    $('fullUpdate').hidden=!sgOffer?.incremental
    if(offeredVersion){
      $('installUpdate').textContent=(sgOffer.incremental?'增量更新':'完整安装')+' · '+sizeUpdate(sgOffer.bytes)
      if(sgOffer.incremental)$('fullUpdate').textContent='完整安装 · '+sizeUpdate(sgOffer.fullBytes)
    }
    $('updateStatus').textContent=offeredVersion?'可升级至 v'+offeredVersion+' · '+(sgOffer.incremental?'增量更新':'完整更新')+' · '+sizeUpdate(sgOffer.bytes)+(sgOffer.incremental?'，节省 '+(100*(1-sgOffer.bytes/sgOffer.fullBytes)).toFixed(2)+'%':''):'已是最新版本 · '+new Date().toLocaleString()
    $('installUpdate').hidden=!offeredVersion
    $('releaseTag').textContent=offeredVersion?'有新版本':'v'+harnessReleases[0].version
    // The release tag signals an available build without covering the workspace.
    return true
  }catch(e){
    $('updateStatus').textContent='检查失败，可稍后重试。'+e.message.split('Error: ').at(-1).slice(0,150)
    return false
  }finally{sgChecking=$('checkUpdate').disabled=false}
}
$('checkUpdate').onclick=()=>updateSchedule.manual()
function sizeUpdate(n){return (n/1048576).toFixed(2)+' MB'}
$('installUpdate').onclick=()=>applyBuild(!sgOffer?.incremental)
$('fullUpdate').onclick=()=>applyBuild(true)
$('pauseUpdate').onclick=async()=>{
  if(await call('pauseUpdate'))$('pauseUpdate').disabled=true
}
async function applyBuild(full){
  if(!offeredVersion||sgInstalling||sgChecking)return
  if(liveRuns.size||running)return toast("请在所有任务结束后安装更新")
  const selected=sgOffer
  if(!await consent('安装 SG Harness v'+offeredVersion+'？',(full?'完整安装 · ':'增量更新 · ')+sizeUpdate(full?sgOffer.fullBytes||sgOffer.bytes:sgOffer.bytes)+'。校验后将自动重启，请先保存未发送的内容。工作区、会话和账户会保留。','下载并重启'))return
  if(selected!==sgOffer)return toast('版本已变化，请重新确认')
  sgInstalling=$('checkUpdate').disabled=$('installUpdate').disabled=true
  $('pauseUpdate').disabled=false
  $('updateProgress').hidden=false
  $('updateProgress').value=0
  $('updateStatus').textContent='正在下载已签名清单对应的安装包…'
  try{await call('installUpdate',{version:offeredVersion,full})}
  catch(e){
    const message=e.message.split('Error: ').at(-1).slice(0,150)
    $('updateStatus').textContent=(message.includes('已暂停')?'':'更新失败。')+message
    $('pauseUpdate').hidden=true
    $('updateProgress').hidden=true
    sgInstalling=$('checkUpdate').disabled=$('installUpdate').disabled=false
  }
}
const updateSchedule=createUpdateSchedule({
  check:checkBuild,
  enabled:()=>!profile.smoke&&$('autoUpdate').checked,
  ready:()=>ready&&!sgInstalling,
  waiting:auto=>{$('updateStatus').textContent=auto?'当前离线，联网后自动检查':'当前离线，请联网后重试'}
})
updateSchedule.start(3500)

function notesFor(row){return noteLearning.context(prefs,row)}
function showLearnedNotes(){
  for(const [id,key] of [['personalList',''],['projectList',projectKey]]){
    const list=$(id)
    list.replaceChildren()
    const records=id==='projectList'&&!key?[]:noteLearning.entries(prefs,key)
    if(!records.length)actElement(list,'div','noteEmpty',id==='personalList'?'还没有识别到长期偏好，例如「以后请用中文回答」。':'还没有识别到项目约定，例如「本项目使用 pnpm」。')
    for(const note of records){
      const entry=actElement(list,'div','learnedNote')
      actElement(entry,'span','',note.value)
      actElement(entry,'small','',new Date(note.at).toLocaleDateString())
      const forget=actButton(entry,'忘记这条记忆','X')
      forget.onclick=()=>{
        prefs.learnedNotes=prefs.learnedNotes.filter(n=>n!==note)
        rememberPrefs()
        showLearnedNotes()
        $('notesStatus').textContent='已忘记 · 后续新任务生效'
      }
    }
  }
}
$('notesEnabled').onchange=()=>{
  prefs.notesEnabled=$('notesEnabled').checked
  rememberPrefs()
  $('notesStatus').textContent=prefs.notesEnabled?'已启用自动记忆':'已停用学习和使用记忆'
}
$('saveNotes').onclick=async()=>{
  const enabled=$('notesEnabled').checked,personalNote=$('personalNote').value.trim()
  const projectNotes={...prefs.projectNotes},note=$('projectNote').value.trim()
  if(note)projectNotes[projectKey]=note
  else delete projectNotes[projectKey]
  const patch={notesEnabled:enabled,personalNote,projectNotes}
  $('saveNotes').disabled=true
  try{
    const ok=await privateHistory.setItem('preferences',JSON.stringify([{...prefs,...patch}]))
    if(ok)Object.assign(prefs,patch)
    $('notesStatus').textContent=ok?(enabled?'已保存 · 后续新任务生效':'已保存 · 暂不使用'):'保存失败，请重试'
  }finally{$('saveNotes').disabled=false}
}
