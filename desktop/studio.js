'use strict'
function ask(label,initial=''){
  $('entryLabel').textContent=label
  $('entryText').value=initial
  $('entry').returnValue=''
  $('entry').showModal()
  $('entryText').focus()
  return new Promise(resolve=>{
    $('entry').onclose=()=>resolve($('entry').returnValue==='ok'?$('entryText').value.trim():null)
  })
}
let target={}, decision=null, quotaTimer, lastView
function drawMeter(card,a,view,mini){
  const windows=[...a.windows].sort((a,b)=>a.percent-b.percent)
  // A zero local spending cap carries no provider balance or percentage.
  const unlimited=a.url&&a.cap===0
  if(mini){
    const head=el(card,'div','','row')
    el(head,'div',a.name[0],'badge '+a.family)
    el(head,'strong',a.name).title=a.name+' · '+a.model
    if(unlimited&&!a.blocked){
      el(head,'b','∞ 不限','uncapped')
      const used='今日已用 '+a.used.toLocaleString('zh-CN')+' Token'
      el(card,'small','本地日预算 · '+used,'dailyUsage')
      card.title='本地日预算不限，服务商额度以实际账户为准。'+used
      return
    }
    el(head,'b',windows.length?windows[0].percent.toFixed(2)+'%':'—')
  }
  if(mini&&a.url&&(a.blocked||!windows.length)){
    el(card,'small',a.blocked||'本地日预算暂无数据')
    return
  }
  if(!windows.length&&!a.url){
    const message=a.stale?'数据已过期，等待更新':a.pending?'正在同步额度…':profile.smoke?'隔离测试 · 未读取':a.blocked||({cursor:'Cursor 额度需连接 T3 并启用相应用量池',codex:'Codex CLI 未返回额度，请检查订阅登录或稍后刷新','antigravity-cli':'agy 未返回额度，请检查客户端登录'})[a.family]||'客户端未返回额度'
    el(card,mini?'small':'p',message)
  }
  for(const w of mini?windows.slice(0,1):windows){
    const row=mini?card:el(card,'div','','meterRow')
    const label=({Weekly:'每周',Daily:'每日',primary:'主额度',secondary:'次额度',autoPercentUsed:'自动池',apiPercentUsed:'API 池'})[w.label||w.id]||w.label||w.id
    if(!mini)el(row,'span',label)
    const bar=el(row,'progress','',w.percent<20?'low':'')
    bar.max=100;bar.value=w.percent;bar.setAttribute('aria-label',label+'剩余')
    if(!mini)el(row,'b','剩 '+w.percent.toFixed(2)+'%')
    el(row,'small',mini?label+' · '+(a.url?(a.provider==='local'?'本地模型':'API'):a.source):(w.reset?fmtTime(w.reset)+' 重置':'未提供重置时间'))
    if(w.at)row.title='数据时间 '+fmtTime(w.at)

  }
}
let manualQuota=false,quotaRequest=0
function quotaNotice(view,reused){
  const clients=Object.values(view.rows).filter(a=>!a.url&&!a.disabled&&a.blocked!=='未安装客户端')
  if(!clients.length)return '暂无可刷新的客户端额度'
  const missing=clients.filter(a=>a.cached||!a.windows.length)
  if(missing.length===clients.length)return '额度刷新失败，未获取到最新数据'
  if(missing.length)return '部分额度刷新成功 · '+missing.map(a=>a.name).join('、')+' 未更新'
  return reused?'额度已是最新':'额度刷新成功'
}
function requestQuota(refresh){
  return call('accounts',{refresh})
}
function paintMeters(view){
  clearTimeout(quotaTimer)
  $('meters').replaceChildren()
  for(const a of Object.values(view.rows)){
    const button=action($('meters'),'',()=>$('quota').click(),'')
    if(a.url)button.dataset.account=a.id
    drawMeter(button,a,view,true)
  }
  if(manualQuota||!profile.smoke)quotaTimer=setTimeout(syncQuota,view.busy||manualQuota?420:185000)
}
async function syncQuota(manual=false){
  clearTimeout(quotaTimer)
  if(!ready)return void(quotaTimer=setTimeout(syncQuota,1500))
  if(manual){
    manualQuota=true
    $('refreshQuota').disabled=true
  }
  const request=++quotaRequest
  try{
    const view=await requestQuota(manual||(!profile.smoke&&!lastView))
    if(request!==quotaRequest)return
    // A forced read inside the client's five-second cooldown can return immediately.
    const notice=manualQuota&&!view.busy&&quotaNotice(view,manual&&view.at===lastView?.at)
    if(notice)manualQuota=false
    lastView=view
    if($('studio').open&&!$('accountPage').hidden)renderAccounts(view,true)
    else paintMeters(view)
    if(notice)toast(notice)
  }catch(e){
    if(request!==quotaRequest)return
    if(manualQuota){
      manualQuota=false
      $('refreshQuota').disabled=false
      $('quotaNote').textContent='额度同步失败，请稍后重试'
      toast('额度刷新失败，请稍后重试')
    }else if(!running)$('meters').textContent='额度同步失败 · '+e.message
    quotaTimer=setTimeout(syncQuota,30000)
  }
}
const fmtTime=stamp=>new Date(1000*stamp).toLocaleString()
const taskState=s=>states[s]||({interrupted:'中断待核对',returned:'已返回',incomplete:'未完成',running:'执行中'})[s]||s
function el(parent,tag,text='',css=''){
  const item=document.createElement(tag)
  item.textContent=text
  item.className=css
  parent.append(item)
  return item
}
function action(parent,text,fn,css='outlined'){
  const b=el(parent,'button',text,css)
  b.type='button'
  b.onclick=fn
  return b
}
function invalidate(){
  decision=null
  $('decision').replaceChildren()
  $('dispatch').disabled=true
}
function tab(id){
  if(!ready||switchingChat)return false
  invalidate()
  for(const n of ['goal','task','route','account']){
    $(n+'Page').hidden=n!==id
    $(n+'Tab').classList.toggle('chosen',n===id)
  }
  if(!$('studio').open)$('studio').showModal()
  $('studio').scrollTop=0
  return true
}
$('studio').onclose=()=>{
  target={}
  resetGoalForm()
  $('requestText').value=''
  resetModelForm()
  $('accountList').replaceChildren()
  invalidate()
}
$('goals').onclick=$('goalTab').onclick=async()=>{
  if(tab('goal'))renderGoals(await call('board'))
}
$('taskTab').onclick=async()=>{
  if(!tab('task'))return
  const board=await call('board')
  $('taskList').replaceChildren()
  if(!board.jobs.length)el($('taskList'),'p','还没有模型任务。')
  for(const j of board.jobs){
    const node=el($('taskList'),'details')
    el(node,'summary',taskState(j.status)+' · '+j.prompt.slice(0,52))
    const goal=board.goals.find(g=>g.id===j.goal)
    if(j.round)el(node,'p','持续迭代 · 第 '+j.round+' 轮'+(j.handoff?'\n'+j.handoff:''))
    el(node,'p',fmtTime(j.at)+(goal?' · '+goal.title+' / 第 '+(j.index+1)+' 步':'')+'\n'+j.prompt)
    j.stages.forEach((s,i)=>{
      el(node,'strong',(s.label||'直连')+' · '+(labels[s.name]||s.name)+' · '+taskState(s.status))
      if(s.review_skipped)el(node,'p','验收通过，按需策略已跳过复核')
      el(node,'p',[s.model,duration(s.ms),(s.tokens??s.reported??'—')+' tokens',s.run_id].filter(Boolean).join(' · '))
      if(s.requests)el(node,'p',s.requests+' 次用量回报 · 输入 '+(s.input??'—')+' · 输出 '+(s.output??'—')+' · 缓存 '+(s.cached??'—')+' · 命中率 '+(s.input&&s.cached!=null?(100*s.cached/s.input).toFixed(2)+'%':'—'))
      for(const c of j.children.filter(c=>c.stage===i+1)){
        el(node,'p','↳ '+c.role+' · '+taskState(c.status)+' · '+duration(c.ms)+' · '+(c.tokens??'—')+' tokens\n'+c.task+'\n'+(c.summary||''))
      }
    })
  }
}
async function goalAction(action,goal,extra={}){
  renderGoals(await call('goal',{action,goal,...extra}))
}
$('createForm').onsubmit=async e=>{
  e.preventDefault()
  const form=$('createForm')
  await goalAction(form.dataset.goal?'edit':'create',form.dataset.goal,{index:Number(form.dataset.index),title:$('goalTitle').value,criteria:$('criteria').value,steps:$('milestones').value})
  resetGoalForm()
  $('createGoal').open=false
}
function resetGoalForm(){
  const form=$('createForm')
  form.reset()
  delete form.dataset.goal
  delete form.dataset.index
  $('createGoal').querySelector('summary').textContent='＋ 新建目标'
}
$('cancelEdit').onclick=()=>{resetGoalForm();$('createGoal').open=false}
function renderGoals({goals,jobs}){
  $('goalList').replaceChildren()
  if(!goals.length)$('createGoal').open=true
  for(const g of goals){
    const n=g.evidence.length, id=g.id
    const status={active:'进行中',paused:'暂停',archived:'归档',completed:'已验收'}[g.status]
    const card=el($('goalList'),'div','','card')
    const heading=el(card,'div','','goalHeading')
    el(heading,'strong',g.title)
    el(heading,'span',status+'  '+n+'/'+g.steps.length,'goalCount '+g.status)
    const progress=el(card,'progress')
    progress.setAttribute('aria-label',g.title+' · '+status)
    progress.max=g.steps.length
    progress.value=n
    el(card,'p','验收要求 · '+g.criteria)
    g.steps.forEach((v,i)=>{
      const record=g.evidence[i]
      const label=record?.source==='verified'?'自动验收':record?.source==='manual'?'人工验收':'验收记录'
      el(card,'p',(i<n?'✓ ':i===n?'→ ':'○ ')+v+(record?'\n    '+label+' · '+record.text:''),i===n?'warn':'')
    })
    const latest=jobs.find(j=>j.goal===id&&j.index===n)
    if(g.cycle)el(card,'p','累计 '+g.cycle.total+' 轮 · '+g.cycle.note+(g.cycle.summary?'\n上轮交接 · '+g.cycle.summary:''))
    if(latest)el(card,'p','本步最近执行 · '+taskState(latest.status)+' · '+fmtTime(latest.at))
    const row=el(card,'div','','row')
    if(['active','paused'].includes(g.status))action(row,'持续迭代',async()=>{
      if(running)return toast('请等待当前任务结束后再启动持续迭代')
      const n=await ask('每批轮数上限（1 至 1000） · '+(conn.pin?conn.model:'自动分流'),'8')
      if(n===null)return
      if(!/^\d+$/.test(n)||Number(n)<1||Number(n)>1000)return toast('请输入 1 至 1000 的整数')
      if($('input').value||queuedAssets.length)return toast('请先清理输入框或在新会话中执行')
      $('studio').close()
      await goalCommand('/goal resume --rounds '+n,id)
    })
    if(g.status==='active'){
      action(row,'执行本步',()=>openRouter({goal:id,index:n,title:g.title,text:g.steps[n],criteria:g.criteria}),'primary')
      action(row,'委派调查',()=>openRouter({goal:id,index:n,title:g.title,text:g.steps[n],criteria:g.criteria,child:true}))
      action(row,'暂停',()=>goalAction('pause',id))
      action(row,'人工验收',async()=>{
        const evidence=await ask('确认已完成「'+g.steps[n]+'」？请填写测试结果或其他验收证据。')
        if(evidence?.trim())goalAction('accept',id,{index:n,evidence})
      })
    }
    if(['active','paused'].includes(g.status))action(row,'编辑',()=>{
      const form=$('createForm')
      form.dataset.goal=g.id
      form.dataset.index=n
      $('goalTitle').value=g.title
      $('milestones').value=g.steps.slice(n).join('\n')
      $('criteria').value=g.criteria
      $('createGoal').querySelector('summary').textContent='修改目标与剩余里程碑'
      $('createGoal').open=true
      $('studio').scrollTop=0
    })
    if(g.status==='paused')action(row,'恢复为进行中',()=>goalAction('resume',id))
    if(g.status==='archived')action(row,'恢复目标',()=>goalAction('restore',id))
    else action(row,'归档',()=>goalAction('archive',id))
  }
}
$('router').onclick=()=>openRouter({})
$('routeTab').onclick=()=>openRouter($('studio').open&&target.goal?target:{text:$('requestText').value||$('input').value})
async function openRouter(options={}){
  if(!tab('route'))return
  target=options
  $('requestText').readOnly=!!(target.goal||target.resume)
  $('requestText').value=target.resume?pending:target.goal?target.text+'\n验收要求 · '+target.criteria:options.text||$('input').value
  $('goalTag').textContent=target.resume?'续跑原账号的当前阶段，后续阶段需重新派发':target.goal?'· '+target.title:''
  $('modeNote').textContent=(readonly?'强制只读':'默认权限')+' · API '+(modes[$('mode').value]||'自动深度')+' · 完全访问仅用于直连 Codex'
  $('flow').value=options.child?'child':'single'
  $('flow').disabled=!!target.resume
  $('adaptive').checked=false
  $('compact').checked=false
  $('compact').closest('label').hidden=!!target.resume
  $('stage').value='auto'
  $('pin').replaceChildren(new Option('自动分配','auto'))
  $('compute').disabled=true
  $('flow').onchange()
  let view
  try{view=await call('accounts',{})}
  finally{$('compute').disabled=false}
  if(!$('studio').open||$('routePage').hidden||target!==options)return
  for(const row of Object.values(view.rows)){
    const opt=new Option(row.name+(row.blocked?' · '+row.blocked:''),row.id)
    opt.disabled=!!row.blocked
    $('pin').add(opt)
  }
  if(conn.pin&&view.rows[conn.pin]&&!view.rows[conn.pin].blocked)$('pin').value=conn.pin
  for(const k of ['ideas','build','review']){
    const pick=$(k+'Pin')
    pick.replaceChildren(...Array.from($('pin').options,o=>o.cloneNode(true)))
    pick.value='auto'
  }
  $('flow').onchange()
  if(target.resume)$('compute').click()
}
$('flow').onchange=()=>{
  const chain=['chain','pair'].includes($('flow').value)
  $('ideasPin').closest('label').hidden=$('flow').value==='pair'
  $('adaptiveRow').hidden=!chain
  $('stagePins').hidden=!chain
  $('stage').disabled=$('flow').value!=='single'||!!target.resume
  $('pin').disabled=chain||!!target.resume
  if($('stage').disabled)$('stage').value='auto'
  if($('pin').disabled)$('pin').value='auto'
  invalidate()
}
$('routeForm').oninput=invalidate
$('routeForm').onsubmit=async e=>{
  e.preventDefault()
  invalidate()
  const args=()=>({prompt:$('requestText').value,mode:$('mode').value,readonly,flow:$('flow').value,
    compact:$('compact').checked,adaptive:!$('adaptiveRow').hidden&&$('adaptive').checked,
    pins:['chain','pair'].includes($('flow').value)?Object.fromEntries(($('flow').value==='chain'?['ideas','build','review']:['build','review']).map(k=>[k,$(k+'Pin').value])):{},
    pin:$('pin').value,stage:$('stage').value,goal:target.goal,index:target.index,resume:!!target.resume})
  const original=args()
  const result=await call('routePreview',original)
  if(JSON.stringify(original)!==JSON.stringify(args())||$('routePage').hidden||!$('studio').open)return
  invalidate()
  decision=result
  el($('decision'),'p','复杂度 '+result.score+' · '+(result.reasons.map(r=>r.label).join('、')||'常规任务')+(result.rule?' · 规则 '+result.rule:''))
  if(original.adaptive)el($('decision'),'p','按需复核已开启 · 仅在实施结果未验证时交给复核账号。')
  for(const s of result.steps){
    const node=el($('decision'),'div','','card')
    el(node,'strong',s.label+' → '+s.name+' / '+s.model+(s.readonly?' · 只读':''))
    if(s.why)el(node,'p',s.why)
    el(node,'p',s.source+' · '+(s.windows.length?s.windows.map(w=>(w.label||w.id)+' 剩 '+w.percent.toFixed(2)+'%').join(' / '):'无额度数据'))
    el(node,'p',(s.url||labels[s.provider])+' · 总分 '+s.score+'（角色 '+s.base+'，额度 '+s.adjust+'，失败扣分 '+s.penalty+'）')
  }
  if(result.candidates?.length){
    const list=el($('decision'),'details')
    el(list,'summary','查看全部候选与排除原因')
    for(const c of result.candidates){
      const role=result.steps.find(s=>s.role===c.role)
      const outcome=c.blocked||('总分 '+c.score+'（任务 '+c.base+'，额度 '+c.budget+'，失败扣分 '+c.penalty+'）')
      el(list,'p',[role?.label,c.name,c.provider,c.model,role?.id===c.id?'已选中':'',outcome].filter(Boolean).join(' · '))
    }
  }
  if(target.goal){
    const detail=el($('decision'),'details')
    el(detail,'summary','查看实际目标与此前验收记录')
    el(detail,'p',decision.prompt)
  }
  $('dispatch').disabled=false
}
$('dispatch').onclick=()=>{
  if(!decision)return
  if(running)return toast('当前会话正在执行任务，请在新会话中派发或等待本轮结束')
  const {prompt,ticket}=decision
  $('studio').close()
  submit(prompt,!!target.resume,ticket)
}
$('toAccounts').onclick=$('accountTab').onclick=()=>openAccounts()
$('addModel').onclick=()=>openAccounts(true)
async function openAccounts(create=false){
  if(tab('account')){
    const view=await call('accounts',{refresh:!profile.smoke&&!lastView?.at})
    if(!$('studio').open||$('accountPage').hidden)return
    $('policy').value=JSON.stringify(view.routes,null,2)
    renderAccounts(view)
    if(create)showModelForm()
  }
}
async function account(action,id,extra={}){
  if(liveRuns.size||running){toast('请在所有任务结束后修改路由账号或规则');return false}
  const view=await call('account',{action,id,...extra})
  if(action==='remove'||action==='rules')$('policy').value=JSON.stringify(view.routes,null,2)
  if(action==='edit'&&!view.rows[id].url){
    // Keep unsaved rules when a native model ID changes.
    try{
      const draft=JSON.parse($('policy').value)
      draft.models[id]=view.routes.models[id]
      $('policy').value=JSON.stringify(draft,null,2)
    }catch{/* Leave incomplete JSON for the user to finish. */}
  }
  lastView=view
  renderAccounts(view)
  pinChoices(view)
  if(action==='edit'&&conn.provider==='router'&&conn.pin===id){
    conn.model=view.rows[id].name
    rememberView()
    update()
  }
  if(action==='remove'&&editingModel?.id===id)resetModelForm()
  return true
}
$('includeConfig').onclick=()=>account('configured',null)
$('refreshQuota').onclick=()=>syncQuota(true)
function showRules(){
  const list=$('ruleList')
  list.replaceChildren()
  let routes
  try{routes=JSON.parse($('policy').value)}catch{return}
  if(!Array.isArray(routes?.rules))return
  for(const [index,rule] of routes.rules.entries()){
    if(!rule||!Array.isArray(rule.keywords))continue
    const row=el(list,'div','','row')
    const role=Array.from($('ruleRole').options).find(o=>o.value===(rule.role||'auto'))?.text
    el(row,'span',[role,rule.keywords.join('、')||'任意关键词',rule.min?'复杂度 ≥ '+rule.min:'', '→ '+(lastView.rows[rule.provider]?.name||'账号已移除')].filter(Boolean).join(' · '),'grow')
    action(row,'删除',()=>{
      routes.rules.splice(index,1)
      $('policy').value=JSON.stringify(routes,null,2)
      showRules()
    })
  }
}
$('policy').oninput=showRules
$('addRule').onclick=()=>{
  let routes
  try{routes=JSON.parse($('policy').value)}catch{return toast('请检查高级设置中的 JSON')}
  if(!Array.isArray(routes?.rules))return toast('缺少 rules 规则列表')
  const provider=$('ruleTarget').value,role=$('ruleRole').value
  if(!lastView.rows[provider])return toast('请选择有效账号')
  const keywords=$('ruleWords').value.split(/[,，、]/).map(s=>s.trim()).filter(Boolean)
  const name=($('ruleRole').selectedOptions[0].text+' · '+lastView.rows[provider].name).slice(0,100)
  routes.rules.push({name,provider,role,keywords,min:0})
  $('policy').value=JSON.stringify(routes,null,2)
  $('ruleWords').value=''
  showRules()
}
function accountOptions(view){
  const rows=Object.values(view.rows),target=$('ruleTarget'),previous=target.value
  target.replaceChildren(...rows.map(a=>new Option(a.name+' · '+a.provider,a.id)))
  if(view.rows[previous])target.value=previous
  showRules()
  const box=$('directImports')
  box.replaceChildren()
  for(const m of savedModels){
    if(rows.some(r=>r.provider===m.provider&&r.model===m.model&&r.url?.replace(/\/+$/,'')===m.url))continue
    const family=/^gemini/i.test(m.model)?'antigravity-cli':/^gpt/i.test(m.model)?'codex':/^deepseek/i.test(m.model)?'cursor':'balanced'
    const title=Array.from($('family').options).find(o=>o.value===family).text
    const row=el(box,'div','','row')
    el(row,'span','已保存直连 · '+m.model+' · '+new URL(m.url).host,'grow')
    const add=action(row,'加入调度池',async()=>{
      if(add.disabled)return
      add.disabled=true
      try{
        const name=m.model.slice(0,60)
        const alias=rows.some(a=>a.name===name)?await ask('为该连接指定不同的账号名',name):name
        if(!alias||!await consent('允许自动派发给 '+alias+'？',m.url+' · '+m.model+' · '+title+' · 每日预算 180000 Token。任务和项目上下文可能发送到此地址。密钥单独保存到当前账户，移除直连不会移除此账号。','加入调度池'))return
        if(await account('add',null,{...m,name:alias,cap:180000,family,reuseDirect:true}))toast('已加入调度池，可调整任务偏好和预算')
      }finally{add.disabled=false}
    })
  }
}
function renderAccounts(view,poll=false){
  if(!$('studio').open||$('accountPage').hidden)return
  lastView=view
  if(!$('policy').value.trim())$('policy').value=JSON.stringify(view.routes,null,2)
  if(!poll)accountOptions(view)
  $('includeConfig').hidden=!info.configured||Object.values(view.rows).some(a=>a.provider==='configured')
  $('includeConfig').textContent='加入项目 API · '+info.host+' / '+info.model
  $('refreshQuota').disabled=manualQuota||view.busy
  $('quotaNote').textContent=(view.busy?'正在同步本机客户端…':view.at?'上次同步 '+fmtTime(view.at):profile.smoke?'隔离测试 · 未查询真实客户端':'正在连接本机客户端…')+'  '+view.notes.join(' · ')
  paintMeters(view)
  // Updating native quotas must never replace an active API password field.
  if(poll&&$('accountList').childElementCount){
    for(const card of $('accountList').querySelectorAll('[data-native]'))card.remove()
  }else if(poll)poll=false
  const active=document.activeElement
  const fields=new Map([...$('accountList').querySelectorAll('input[data-id]')].map(i=>[i.dataset.id,i]))
  if(!poll)$('accountList').replaceChildren()
  const fragment=document.createDocumentFragment()
  for(const a of Object.values(view.rows)){
    if(poll&&a.url)continue
    const card=el(fragment,'div','','card')
    card.dataset.account=a.id
    if(!a.url)card.dataset.native=a.id
    const row=el(card,'div','','row')
    el(row,'div',a.name[0],'badge '+a.family)
    el(row,'strong',a.name===a.model?a.name:a.name+' · '+a.model)
    el(row,'div','','grow')
    const edit=action(row,'编辑',()=>showModelForm(a))
    edit.setAttribute('aria-label','编辑 '+a.name)
    edit.dataset.edit=a.id
    action(row,a.disabled?'启用':'停用',()=>account('toggle',a.id))
    if(a.url){
      const vision=action(row,a.vision===false?'文字模式':'图文模式',()=>account('vision',a.id))
      if(vision)vision.title='图片任务仅分配给图文模式。纯文本模型请切换为文字模式。'
      action(row,'预算',async()=>{
        const cap=await ask('每日 Token 上限，0 表示不限',String(a.cap))
        if(cap!==null)account('limit',a.id,{cap})
      })
      action(row,'移除',async()=>{if(await consent('移除 '+a.name+'？','已保存的路由密钥和指向该账号的规则也会一并移除。','移除'))account('remove',a.id)})
      const used=a.used.toLocaleString('zh-CN')
      el(card,'p',a.url+' · '+(a.cap===0?'本地日预算不限 · 今日已用 '+used:'今日 '+used+' / '+a.cap.toLocaleString('zh-CN'))+' Token')
      const controls=el(card,'div','','row accountPrefs')
      const audio=action(controls,a.audio?'音频输入已开':'开启音频输入',()=>account('audio',a.id))
      if(audio)audio.title='仅为支持 input_audio 的模型开启。分析有声视频时还需图文模式。'
      el(controls,'span','任务偏好').title='只调整自动路由时的评分，指定账号时不会改派'
      const select=$('family').cloneNode(true)
      select.removeAttribute('id')
      select.setAttribute('aria-label',a.name+' 任务偏好')
      select.value=a.family
      select.onchange=()=>account('preference',a.id,{family:select.value})
      controls.append(select)
      el(controls,'div','','grow')
      action(controls,conn.pin===a.id?'当前指定':'使用此模型',()=>selectAccount(a),'outlined chooseAccount').disabled=!!a.blocked
      if(a.provider==='api'&&!a.locked){
        const saved=el(card,'div','','row keySaved')
        el(saved,'span','密钥已加密保存 · 当前账户自动使用')
        action(saved,'忘记密钥',async()=>{
          if(await consent('忘记已保存的密钥？',a.name,'忘记'))account('forget',a.id)
        })
      }
      if(a.locked){
        const line=el(card,'div','','row accountKey')
        const key=el(line,'input')
        key.placeholder='API Key · 仅当前账户保存'
        key.type='password'
        key.dataset.id=a.id
        key.value=fields.get(a.id)?.value||''
        key.autocomplete='off'
        const direct=savedModel(a.provider,a.url)?.model===a.model
        const save=action(line,'保存密钥',async()=>{
          if(save.disabled)return
          const value=key.value.trim()
          if(!value&&!direct)return key.focus()
          save.disabled=true
          try{
            if(await account('unlock',a.id,{key:value,reuseDirect:!value})){
              key.value=''
              toast('已加密保存，下次登录自动使用')
            }
          }catch(e){failed(e)}finally{save.disabled=false}
        })
        if(direct){
          key.placeholder='已保存相同地址和模型的直连密钥，可留空沿用'
          key.oninput=()=>save.textContent=key.value.trim()?'保存密钥':'沿用直连密钥'
          key.oninput()
        }
        key.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();save.click()}}
      }
      if(a.uncertain)action(card,'核对用量',async()=>{
        const used=await ask('请查阅服务商账单，填写今天该账号在 Router 的累计用量')
        if(used)account('reconcile',a.id,{used})
      })
     }else{
      const stamp=Math.min(...a.windows.map(w=>w.at))
      el(card,'p',labels[a.provider]+' · '+(a.source==='未知'?'未获得来源':a.source)+(Number.isFinite(stamp)?' · 数据时间 '+fmtTime(stamp):''))
    }
    drawMeter(card,a,view,false)
    if(a.blocked||a.recent)el(card,'p',[a.blocked,a.recent?'近 5 分钟失败过，降权中':''].filter(Boolean).join(' · '),'warn')
  }
  $('accountList').prepend(fragment)
  if(!poll&&active?.dataset.id)for(const i of $('accountList').querySelectorAll('input[data-id]'))if(i.dataset.id===active.dataset.id)i.focus({preventScroll:true})
}
let editingModel=null
const createLabel=$('createAccount').querySelector('summary')
const newModelTitle=createLabel.textContent
function resetModelForm(){
  editingModel=null
  $('accountForm').reset()
  $('createAccount').open=false
  createLabel.textContent=newModelTitle
  $('saveModelAccount').textContent='加入调度池'
  $('modelName').maxLength=120
  for(const id of ['source','family','endpoint','cap','credential']){
    $(id).closest('label').hidden=false
    $(id).disabled=false
  }
  modelFormHint()
}
function changingProjectConnection(a){
  return a?.provider==='configured'&&($('endpoint').value.trim().replace(/\/+$/,'')!==a.url.replace(/\/+$/,'')||
    $('modelName').value.trim()!==a.model||!!$('credential').value.trim())
}
function modelFormHint(){
  const a=editingModel
  const project=a?.provider==='configured'
  const changed=a?.url&&$('endpoint').value.trim().replace(/\/+$/,'')!==a.url.replace(/\/+$/,'')
  $('accountHint').textContent=!a?'加入后可参与自动分流，也可在执行账号中手动指定。':
    !a.url?'仅修改调度池中的显示名称和客户端模型 ID，不更改登录信息。':
    project?'项目 API 沿用项目配置。单独更换地址、模型 ID 或密钥时，将转成独立 API，项目配置不变。':
    '保留原有路由规则、用量和启用状态。更换服务地址时不会携带原密钥。'
  $('modelKeyLabel').textContent=project&&!changingProjectConnection(a)?'API Key · 留空沿用项目配置':
    project||changed&&a.provider==='api'?'API Key · 请为新连接填写密钥':
    changed?'API Key · 更换地址后不沿用原密钥，本地可空':
    a&&!a.locked?'API Key · 留空保留原密钥':'API Key · 按本机账户加密保存，本地可空'
  $('credential').required=!!(changingProjectConnection(a)||changed&&a.provider==='api')
}
function showModelForm(a=null){
  if($('saveModelAccount').disabled)return
  resetModelForm()
  if(a){
    editingModel=a
    createLabel.textContent='编辑模型 · '+a.name
    $('alias').value=a.name
    $('modelName').value=a.model
    $('saveModelAccount').textContent='保存修改'
    if(a.url){
      $('source').value=a.provider==='local'?'local':'api'
      $('source').disabled=true
      $('endpoint').value=a.url
      $('family').value=a.family
      $('cap').value=a.cap
    }else{
      $('modelName').maxLength=100
      for(const id of ['source','family','endpoint','cap','credential']){
        $(id).closest('label').hidden=true
        $(id).disabled=true
      }
    }
  }
  modelFormHint()
  $('createAccount').open=true
  $('createAccount').scrollIntoView({block:'start'})
  $('alias').focus({preventScroll:true})
  $('alias').select()
}
function backToModel(id){
  const target=Array.from($('accountList').querySelectorAll('[data-edit]')).find(b=>b.dataset.edit===id)
  const button=target||createLabel
  button.focus({preventScroll:true})
  const anchor=target?.closest('.card')||button
  anchor.scrollIntoView({block:'nearest'})
}
$('cancelModel').onclick=()=>{
  const id=editingModel?.id
  resetModelForm()
  backToModel(id)
}
$('createAccount').ontoggle=()=>{
  if(!$('createAccount').open&&editingModel)resetModelForm()
}
$('accountForm').oninput=modelFormHint
resetModelForm()
$('accountForm').onsubmit=async e=>{
  e.preventDefault()
  const save=$('saveModelAccount'),a=editingModel
  if(save.disabled)return
  const d={provider:$('source').value,name:$('alias').value.trim(),model:$('modelName').value.trim(),url:$('endpoint').value.trim(),
    key:$('credential').value.trim(),family:$('family').value,cap:$('cap').value}
  save.disabled=true
  try{
    if(changingProjectConnection(a)){
      if(!await consent('转为独立 API？','此账号将使用新密钥连接 '+d.url+' · '+d.model+'。原路由规则和用量保留，项目配置不变。','确认转换'))return
      d.detach=true
    }
    if(!await account(a?'edit':'add',a?.id||null,d))return
    const id=a?.id||Object.values(lastView.rows).find(r=>r.name===d.name&&r.provider===d.provider)?.id
    resetModelForm()
    if($('studio').open&&!$('accountPage').hidden)backToModel(id)
    toast(a?'模型已更新':'模型已加入调度池')
  }catch(err){failed(err)}finally{save.disabled=false}
}
$('saveRules').onclick=async()=>{
  let routes
  try{routes=JSON.parse($('policy').value)}catch{return toast('请检查高级设置中的 JSON')}
  try{if(!await account('rules',null,{routes}))return}catch(e){return failed(e)}
  $('policy').value=JSON.stringify(lastView.routes,null,2)
  $('policy').closest('details').open=false
}
