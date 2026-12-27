'use strict'
// The planner owns all retention decisions. This view only renders its trace.
const ctxUI={tab:'turns',plan:null,open:new Set(),count:30}
const ctxNames={pin:'已固定',full:'完整保留',excerpt:'已摘录',skipped:'未选中',omit:'已排除',off:'接续关闭',overflow:'超过预算'}
const ctxNumber=n=>Number.isFinite(n)?n.toLocaleString('en-US'):'—'
function ctxEl(parent,tag,cls,text){
  const node=document.createElement(tag)
  node.className=cls
  if(text!=null)node.textContent=text
  parent.append(node)
  return node
}
function ctxIcon(parent,name){
  const el=lucide.createElement(lucide.icons[name])
  el.setAttribute('aria-hidden','true')
  parent.append(el)
}
function resetContextUI(){
  ctxUI.plan=null
  ctxUI.open.clear()
  ctxUI.count=30
  $('ctxFilter').value='all'
  $('memFind').value=''
  selectContextTab('turns')
}
function selectContextTab(tab){
  ctxUI.tab=tab
  for(const btn of document.querySelectorAll('[data-ctx]'))btn.setAttribute('aria-pressed',String(tab===btn.dataset.ctx))
  $('ctxTurns').hidden=tab!=='turns'
  $('ctxPreview').hidden=tab!=='preview'
  $('ctxFocus').hidden=tab!=='focus'
}
for(const btn of document.querySelectorAll('[data-ctx]'))btn.onclick=()=>selectContextTab(btn.dataset.ctx)
function updateHistoryPanel(){
  const view=ctxUI.plan=planHistory($('input').value.trim())
  const paused=!!session.noHistory,blocked=view.blocked
  const ratio=view.used/view.budget
  const excerpt=view.details.filter(d=>d.kind==='excerpt').length
  const omitted=view.total-view.recent-excerpt
  $('carryNow').checked=!paused
  $('memUsed').textContent=blocked?'—':ctxNumber(view.used)
  $('memLimit').textContent=ctxNumber(view.budget)
  $('ctxBase').textContent=view.excluded?'可用原文':'全部原文'
  $('ctxBase').title=view.excluded?'已扣除手动排除的 '+view.excluded+' 轮':'本会话所有可接续的问答'
  $('ctxRaw').textContent=ctxNumber(view.raw)
  $('ctxAfter').textContent=blocked?'—':ctxNumber(view.used)
  $('ctxRing').style.setProperty('--used',ratio*360+'deg')
  $('ctxPercent').textContent=blocked?'!':(ratio*100).toFixed(2)+'%'
  const scale=Math.max(1,view.raw,view.used)
  $('ctxBefore').style.width=view.raw/scale*100+'%'
  $('memFill').style.width=view.used/scale*100+'%'
  const delta=view.raw-view.used
  $('ctxDelta').textContent=!view.raw||blocked||paused?'':delta===0?'无变化':(delta>0?'减少 ':'增加 ')+(Math.abs(delta)/view.raw*100).toFixed(2)+'%'
  $('ctxDelta').classList.toggle('more',delta<0)
  $('memState').textContent=blocked?'请调整预算':paused?'仅本轮':view.keptShorter?'原文更短':view.compressed?'已压缩':view.excluded?'手动筛选':'自动管理'
  $('memFacts').textContent=blocked?'待调整':paused?'仅在本机查看':'完整 '+view.recent+' · 摘录 '+excerpt+' · 未带入 '+omitted
  $('ctxCount').textContent=view.total
  $('focusDot').hidden=!session.focus
  const warning=blocked?'固定内容超出预算，已暂停发送。请取消部分固定，或调高预算。':
    paused?'接续已关闭。这些记录只留在本机，关闭期间的新问答不会加入历史。':
    conn.provider==='local'&&prefs.budget!==4096?'直连本地模型的历史上限为 4,096 Token。':''
  $('ctxWarning').hidden=!warning
  $('ctxWarning').textContent=warning
  $('compactNow').disabled=paused||blocked||view.total<3||session.compactThrough===view.total-2
  $('autoMemory').disabled=!session.compactThrough
  $('memFocus').disabled=$('saveFocus').disabled=paused
  const preview=$('memPreview')
  preview.replaceChildren()
  if(!view.messages.length)ctxEl(preview,'div','ctxEmpty',blocked?'固定内容超出预算，暂无可发送的历史。':'下一轮不携带历史消息。')
  if(view.summary){
    const block=ctxEl(preview,'div','ctxPacket')
    ctxEl(block,'b','',view.messages[0].user)
    const raw=ctxEl(block,'details','ctxWire')
    ctxEl(raw,'summary','','查看完整摘要文本')
    ctxEl(raw,'div','ctxBody',view.summary)
    const lines=ctxEl(block,'div','ctxSlices')
    view.details.forEach((detail,index)=>{
      if(!detail.lines.length)return
      const part=ctxEl(lines,'button','ctxSlice')
      ctxEl(part,'span','','第 '+(index+1)+' 轮')
      ctxEl(part,'span','',detail.lines.map(line=>line.replace(/^#\d+ /,'')).join('\n'))
      ctxIcon(part,'ChevronRight')
      part.title='定位到原始问答'
      part.onclick=()=>locateTurn(index)
    })
    if(session.focus)ctxEl(block,'div','ctxTrace','会话重点 · '+cleanTurn(session.focus).trim().slice(0,640))
  }
  view.details.forEach((d,i)=>{
    if(blocked||!['pin','full'].includes(d.kind))return
    const original=indexTurn(session.journal[i])
    const block=ctxEl(preview,'div','ctxPacket')
    const title=ctxEl(block,'div','row')
    ctxEl(title,'b','grow','第 '+(i+1)+' 轮 · '+ctxNames[d.kind]+' · 约 '+ctxNumber(d.used)+' Token')
    ctxEl(title,'button','ctxLink','查看原文').onclick=()=>locateTurn(i)
    ctxTranscript(block,'你',original.user)
    ctxTranscript(block,'助手',original.assistant)
  })
  if(view.localSummary){
    const block=ctxEl(preview,'div','ctxPacket')
    ctxEl(block,'b','',view.localSummary.user)
    ctxEl(block,'div','ctxBody',view.localSummary.assistant)
  }
  showMatches(true)
}
function locateTurn(i){
  selectContextTab('turns')
  $('ctxFilter').value='all'
  $('memFind').value=''
  ctxUI.count=Math.max(30,session.journal.length-i)
  ctxUI.open.add(session.journal[i])
  showMatches(true)
  const target=$('memHits').querySelector('[data-turn="'+(i+1)+'"]')
  target.scrollIntoView({block:'start'})
  target.querySelector('.ctxToggle').focus({preventScroll:true})
}
function ctxTranscript(parent,label,text,query=''){
  ctxEl(parent,'div','ctxRole',label)
  const body=ctxEl(parent,'div','ctxBody')
  ctxHighlight(body,text,query)
}
function ctxHighlight(node,text,query){
  if(!query){node.textContent=text;return}
  const lower=text.toLowerCase()
  let pos=0,at
  for(let n=0;n<100&&(at=lower.indexOf(query,pos))>=0;n++){
    node.append(text.slice(pos,at))
    ctxEl(node,'mark','',text.slice(at,at+query.length))
    pos=at+query.length
  }
  node.append(text.slice(pos))
}
function ctxUsage(t){
  const run=t.run||{},calls=run.calls||[]
  const models=[...new Set(calls.map(c=>c.source).filter(Boolean))]
  if(!models.length&&run.source)models.push(run.source)
  const reported=calls.length&&calls.every(c=>c.reportedModel)
  const total=key=>calls.length&&!run.partial&&calls.every(c=>Number.isFinite(c[key]))?
    calls.reduce((n,c)=>n+c[key],0):null
  const input=total('input'),output=total('output'),cached=total('cached')
  return {input,output,cached,calls,models,reported,total:input!=null&&output!=null?input+output:null,
    name:models.length?models.join(' / '):'模型未记录'}
}
async function chooseTurn(t,mode){
  if(session.noHistory)return
  const old=t.keep
  if(old===mode)delete t.keep
  else t.keep=mode
  const position=$('prefsScroll').scrollTop
  if(t.keep==='pin'&&planHistory($('input').value.trim()).blocked){
    t.keep=old
    const {user,assistant}=indexTurn(t)
    return toast(Math.max(user.length,assistant.length)>12000?'单条消息超过 12,000 字符，请将关键内容写入会话重点。':'固定原文超过预算或 60 轮上限，请调整预算或取消其他固定。')
  }
  try{
    await saveJournal()
  }catch(e){t.keep=old;failed(e)}
  updateHistoryPanel()
  $('prefsScroll').scrollTop=position
  update()
}
function ctxTurnBody(container,t,d,u,query){
  const run=t.run||{}
  const stats=ctxEl(container,'div','ctxStats')
  for(const [key,n] of [['输入',u.input],['输出',u.output],['缓存输入',u.cached]]){
    const col=ctxEl(stats,'div','')
    ctxEl(col,'span','',key)
    ctxEl(col,'b','',ctxNumber(n))
  }
  const before=ctxEl(stats,'div','')
  ctxEl(before,'span','','当轮历史 · 估算')
  ctxEl(before,'b','',ctxNumber(run.historyRaw)+' → '+ctxNumber(run.historyTokens))
  if(u.calls.length){
    const table=ctxEl(container,'details','ctxCalls')
    ctxEl(table,'summary','',u.calls.length+' 次调用 · '+(u.reported?'模型由执行端回报':'部分模型仅有配置或历史记录')+(u.total===null?' · 用量不完整':''))
    for(const c of u.calls){
      const line=ctxEl(table,'div','')
      ctxEl(line,'span','',(c.source||'模型未记录')+(c.role==='summarizer'?' · 压缩':'')+(c.reportedModel?'':'（未核实）'))
      ctxEl(line,'span','',c.failed?'未收到用量':'输入 '+ctxNumber(c.input)+'  ·  输出 '+ctxNumber(c.output)+'  ·  缓存 '+ctxNumber(c.cached))
    }
  }else ctxEl(container,'div','ctxHint','没有可关联的用量回报。仅显示已有记录，缺失值以 — 表示。')
  const trace=ctxEl(container,'div','ctxTrace')
  ctxEl(trace,'b','',ctxUI.plan.blocked?'等待调整固定内容':'下一轮 · '+ctxNames[d.kind]+'　'+ctxNumber(d.cost)+' → '+ctxNumber(d.used)+' Token（估算）')
  if(d.lines.length)ctxEl(trace,'div','ctxBody',d.lines.join('\n'))
  else if(['full','pin'].includes(d.kind))ctxEl(trace,'div','ctxHint','带入整轮问答，已识别的密钥会被遮盖。')
  else ctxEl(trace,'div','ctxHint',d.kind==='skipped'?'本轮未被选入摘要，仍可固定原文。':'本轮内容不会附加到下一条消息。')
  ctxTranscript(container,'你 · 原文',t.user,query)
  ctxTranscript(container,'助手 · 原文',t.assistant,query)
}
function showMatches(preserve=false){
  const plan=ctxUI.plan
  if(!plan)return
  const query=$('memFind').value.trim().toLowerCase(),filter=$('ctxFilter').value
  const list=$('memHits')
  if(!preserve)ctxUI.count=30
  list.replaceChildren()
  let shown=0
  const peak=session.journal.reduce((max,t)=>Math.max(max,ctxUsage(t).total||0),1)
  for(let i=plan.total-1;i>=0;i--){
    const t=session.journal[i],d=plan.details[i]
    if(filter!=='all'&&d.kind!==filter&&!(filter==='full'&&d.kind==='pin'))continue
    const u=ctxUsage(t)
    const found=query?[t.user,t.assistant,u.name].find(x=>x.toLowerCase().includes(query)):t.user
    if(query&&!found)continue
    if(++shown>ctxUI.count){
      const more=ctxEl(list,'button','ctxMore','加载更多对话')
      more.onclick=()=>{ctxUI.count+=30;showMatches(true)}
      break
    }
    const row=ctxEl(list,'div','ctxTurn')
    row.dataset.kind=d.kind
    row.dataset.turn=String(i+1)
    const head=ctxEl(row,'div','ctxHead')
    const toggle=ctxEl(head,'button','ctxToggle')
    const number=ctxEl(toggle,'span','ctxIndex',String(i+1).padStart(2,'0'))
    number.title='第 '+(i+1)+' 轮'
    const center=ctxEl(toggle,'span','ctxMain')
    const title=ctxEl(center,'span','ctxQuestion')
    const start=query?Math.max(0,found.toLowerCase().indexOf(query)-12):0
    ctxHighlight(title,(start?'…':'')+found.slice(start,start+180).replace(/\s+/g,' '),query)
    const meta=ctxEl(center,'span','ctxMeta')
    ctxEl(meta,'span','ctxOrdinal','第 '+(i+1)+' 轮')
    const model=ctxEl(meta,'span','ctxModel',u.name)
    model.title=u.name+(u.reported?' · 执行端回报':' · 模型未核实')
    if(!u.reported&&u.models.length)ctxEl(meta,'small','','未核实')
    ctxEl(meta,'span','ctxTotal',u.total===null?'用量未回报':ctxNumber(u.total)+' Token')
    if(plan.matched.includes(i+1))ctxEl(meta,'span','ctxMatch','相关')
    if(u.total!=null){
      const bar=ctxEl(toggle,'span','ctxSpark')
      bar.title='输入 '+ctxNumber(u.input)+' · 输出 '+ctxNumber(u.output)+' Token（按本会话单轮峰值缩放）'
      ctxEl(bar,'i','').style.width=(u.input/peak*100)+'%'
      ctxEl(bar,'i','').style.width=(u.output/peak*100)+'%'
    }
    ctxEl(toggle,'span','ctxBadge',ctxNames[d.kind])
    const actions=ctxEl(head,'div','ctxChoices')
    for(const [mode,icon,label] of [['pin','Pin','固定原文'],['omit','EyeOff','排除此轮']]){
      const b=ctxEl(actions,'button','')
      b.setAttribute('aria-pressed',String(t.keep===mode))
      b.title=t.keep===mode?'恢复自动选择':label
      b.setAttribute('aria-label','第 '+(i+1)+' 轮 · '+b.title)
      b.disabled=!!session.noHistory
      ctxIcon(b,icon)
      b.onclick=()=>chooseTurn(t,mode)
    }
    const arrow=ctxEl(actions,'button','ctxArrow')
    ctxIcon(arrow,'ChevronDown')
    const body=ctxEl(row,'div','ctxExpanded')
    function expand(open){
      if(open)ctxUI.open.add(t)
      else ctxUI.open.delete(t)
      body.hidden=!open
      if(open&&!body.childElementCount)ctxTurnBody(body,t,d,u,query)
      for(const button of [toggle,arrow]){
        button.setAttribute('aria-expanded',String(open))
        button.title=(open?'收起':'展开')+'第 '+(i+1)+' 轮原文与用量'
      }
      arrow.setAttribute('aria-label',arrow.title)
    }
    expand(ctxUI.open.has(t))
    arrow.onclick=toggle.onclick=()=>expand(body.hidden)
  }
  if(!shown){
    const empty=ctxEl(list,'div','ctxEmpty')
    ctxIcon(empty,plan.total?'Search':'MessagesSquare')
    ctxEl(empty,'b','',plan.total?'没有匹配的对话':'暂无可接续的对话')
    ctxEl(empty,'span','',plan.total?'尝试其他关键词或清除筛选。':'开启接续后，完成的问答会显示在这里。')
  }
}
