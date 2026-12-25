'use strict'
// Display-only records. Never append this timeline to the model's journal.
const activityNodes=new WeakMap()
let liveActivity,sideActivity,restoreFiles=false
const activityPhases={init:'初始化',planning:'规划',propose:'提出方案',revise:'修订方案',plan:'规划',build:'实施',develop:'开发',review:'复核',verify:'验收',fix:'修复',finish:'收尾',execute:'执行',design:'设计',code:'编码',test:'测试',implement:'实现'}
const activityTools={delegate_task:'委派子任务',read_file:'读取文件',write_file:'写入文件',edit_file:'编辑文件',list_files:'浏览目录',quick_verify:'运行验收',run_bash:'执行命令',run_command:'执行命令',grep_code:'搜索代码',search_files:'搜索文件',apply_patch:'应用补丁',run_tests:'运行测试'}
function actElement(parent,tag,cls,text){
  const el=document.createElement(tag)
  el.className=cls
  if(text!=null)el.textContent=text
  parent.append(el)
  return el
}
function actButton(parent,label,icon){
  const button=actElement(parent,'button','actAction')
  button.type='button'
  button.setAttribute('aria-label',label)
  button.title=label
  const svg=lucide.createElement(lucide.icons[icon])
  svg.setAttribute('aria-hidden','true')
  button.append(svg)
  return button
}
function actText(value,n=280){
  return cleanTurn(String(value||'')).replace(/https?:\/\/\S+/ig,'[链接]').replace(/\b(?:github_pat_|gh[pousr]_)\w+/gi,'[已隐藏]').replace(/\s+/g,' ').trim().slice(0,n)
}
function actExcerpt(text){
  return String(text||'').replace(/<[^>]*>/g,'').replace(/[*_~`]{2,}/g,'').split('](')[0].slice(0,210)
}
function actTime(ms){
  if(ms<1000)return Math.round(ms)+' ms'
  if(ms<60000)return (ms/1000).toFixed(2)+' 秒'
  return Math.floor(ms/60000)+' 分 '+Math.floor(ms/1000%60)+' 秒'
}
function activityDiff(parent,change){
  const head=actElement(parent,'div','inspectFile')
  actElement(head,'strong','grow',change.path)
  if(!change.diff){
    actElement(parent,'div','inspectNote',change.note||'未提供差异')
    return
  }
  actElement(head,'b','addCount','+'+change.added)
  actElement(head,'b','delCount','−'+change.removed)
  const box=actElement(parent,'div','diffCode')
  let a=null,b=null
  for(const line of change.diff.split('\n').slice(2)){
    const h=line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/)
    if(h){a=Number(h[1]);b=Number(h[2])}
    const sign=line[0]
    const meta=h||![' ','+','-'].includes(sign)
    if(!h&&meta){a=b=null}
    const row=actElement(box,'div','diffRow '+(meta?'hunk':sign==='+'?'plus':sign==='-'?'minus':''))
    actElement(row,'span','',meta||sign==='+'||a===null?'':a++)
    actElement(row,'span','',meta||sign==='-'||b===null?'':b++)
    actElement(row,'code','',line)
  }
}
let inspectedRow
// Old sessions retain only a message. Do not infer a network or permission error from exit 1.
function failureText(text){
  const plain=String(text||'').replace(/^RuntimeError\s*·\s*/,'')
  const legacy=plain.match(/^codex 退出码 (\d+)，请检查登录、模型额度和项目授权。$/i)
  return legacy?'Codex 退出码 '+legacy[1]+'。旧版未记录具体原因。':plain
}
function attachFailure(log,diagnostic){
  const last=log.rows.at(-1)
  const stage=log.rows.findLast(r=>r.state==='error'&&r.title.startsWith('阶段结束'))
  for(const r of new Set([stage,last])){
    if(!r||r.state!=='error'||r.evidence?.diagnostic)continue
    r.evidence={...r.evidence,diagnostic}
    r.detail=r===stage?[r.detail,diagnostic.phase].filter(Boolean).join(' · '):diagnostic.title
    if(inspectedRow===r)inspectActivity(log,r)
  }
}
function inspectActivity(log,row){
  const modal=$('actInspect'),body=$('inspectBody'),e=row.evidence||{}
  const previous=inspectedRow===row?body.scrollTop:0
  inspectedRow=row
  $('inspectTitle').textContent=row.title
  body.replaceChildren()
  const meta=actElement(body,'div','inspectMeta')
  meta.dataset.state=row.state
  actElement(meta,'b','',Number.isInteger(e.exit)?'退出码 '+e.exit:({error:'未成功',live:'执行中',ok:'已完成',unknown:'未确认'}[row.state]||'事件'))
  const prior=log.rows.slice(0,log.rows.indexOf(row)+1).reverse()
  const lastModel=prior.find(r=>r.title.startsWith('已委派')||r.title==='模型返回')
  actElement(meta,'span','',row.source||lastModel?.detail?.split(' · 输入 ')[0]||log.source)
  actElement(meta,'time','','开始于 +'+(row.at/1000).toFixed(2)+' s'+(row.span!=null?' · 耗时 '+actTime(row.span):''))
  const block=(title,value)=>{
    if(!value)return
    actElement(body,'h4','',title)
    actElement(body,'pre','inspectCode',value)
  }
  if(e.diagnostic){
    const d=e.diagnostic
    actElement(body,'div','inspectReason',d.title)
    const list=actElement(body,'dl','failureFacts')
    const facts={'失败环节':d.phase,'错误类别':d.code,...d.facts}
    for(const [label,value] of Object.entries(facts)){
      if(value==null||value==='')continue
      actElement(list,'dt','',label)
      actElement(list,'dd','',String(value))
    }
    if(d.hint)actElement(body,'div','inspectNote',d.hint)
  }
  if(e.reason)actElement(body,'div','inspectReason',e.reason)
  if(e.note)actElement(body,'div','inspectNote',e.note)
  if(!row.evidence)block('步骤说明',row.detail||(row.state==='error'?'客户端没有提供更多失败信息。':''))
  block('搜索内容',e.pattern)
  if(!e.changes?.length)block(e.command?'命令中识别的文件':e.pattern?'匹配文件':'路径',e.paths?.join('\n'))
  block('工作目录',e.cwd)
  block('执行命令',e.command)
  for(const c of e.changes||[])activityDiff(body,c)
  block(e.command?'命令输出':'工具返回',e.output)
  if(e.command&&!e.output)actElement(body,'div','inspectNote',row.state==='live'?'等待命令返回…':'没有捕获到输出')
  $('inspectClose').onclick=()=>modal.close()
  modal.onclose=()=>{if(!modal.open){inspectedRow=null;body.replaceChildren()}}
  if(!modal.open)modal.showModal()
  body.scrollTop=previous
}
function actRows(host,log){
  const atEnd=host.scrollHeight-host.scrollTop-host.clientHeight<32
  const frag=document.createDocumentFragment()
  if(log.omitted)actElement(frag,'div','actOmit','已折叠较早的 '+log.omitted+' 条事件')
  for(const row of log.rows){
    const line=actElement(frag,'button','actLine')
    line.type='button'
    line.title='查看步骤详情'
    line.onclick=()=>inspectActivity(log,row)
    line.dataset.state=row.state
    actElement(line,'i','actDot')
    const text=actElement(line,'div','actContent')
    actElement(text,'strong','',row.title)
    const e=row.evidence
    const method=row.key?.startsWith('tool:')?row.detail?.split(' · ')[0]:''
    const summary=[e?.command?[method,actText(e.command,125)].filter(Boolean).join(' · '):row.detail,Number.isInteger(e?.exit)?'退出码 '+e.exit:'',e?.changes?.some(c=>c.diff)?'查看差异':''].filter(Boolean)
    if(summary.length)actElement(text,'div','actDetail',summary.join(' · '))
    if(e?.reason)actElement(text,'div','actWhy',e.reason)
    const time=actElement(line,'time','',row.span!=null?actTime(row.span):'+'+(row.at/1000).toFixed(2)+' s')
    line.append(lucide.createElement(lucide.icons.ChevronRight))
    time.title=row.span!=null?'步骤耗时':'距开始时间'
  }
  host.replaceChildren(frag)
  if(atEnd)host.scrollTop=host.scrollHeight
}
function verifyActivity(log,sessionRow=session){
  if(log.status!=='completed_unverified')return
  const question=sessionRow.items.find(m=>m.turn===log.turn&&m.kind==='user')
  const answer=sessionRow.items.findLast(m=>m.turn===log.turn&&m.kind==='bot')
  const check=question&&answer&&checkIntegral(question.text,answer.text)
  if(!check)return
  const result=log.rows.at(-1)
  if(!result||result.key==='local-number')return
  Object.assign(result,check,{key:'local-number',source:'SG Harness · 本机数值计算',state:check.title==='数值核对一致'?'ok':'info'})
  for(const stage of log.rows)if(stage.title.startsWith('阶段结束'))stage.detail=stage.detail.replace(/^尚未验证/,'已收到模型回复')
  log.numeric=check.title
}
function actStatus(log){
  if(log.numeric)return log.numeric
  if(log===liveActivity)return log.rows.at(-1)?.title||'正在连接'
  return log.status==='completed_unverified'?'已返回':states[log.status]||'上次执行中断'
}
function actRefresh(log,clockOnly=false){
  if(!log)return
  const nodes=activityNodes.get(log)
  if(!nodes)return
  const live=log===liveActivity
  const elapsed=actTime(live?Math.max(0,Date.now()-log.start):log.ms||0)
  nodes.root.classList.toggle('isLive',live)
  nodes.root.classList.toggle('isFailed',log.status==='error'||log.status==='completed_failed_acceptance')
  nodes.time.textContent=elapsed
  if(!clockOnly){
    nodes.name.textContent=log.source
    nodes.status.textContent=actStatus(log)
    nodes.title.textContent=live?'执行中':'执行过程'
    nodes.count.textContent=(log.rows.length+(log.omitted||0))+' 条'
    if(!nodes.entries.hidden)actRows(nodes.entries,log)
  }
  if(sideActivity===log){
    $('activityTime').textContent=elapsed
    if(clockOnly)return
    $('activitySource').textContent=log.source
    $('activityStatus').textContent=actStatus(log)
    $('activityStatus').classList.toggle('isLive',live)
    $('activityCount').textContent=(log.rows.length+(log.omitted||0))+' 条记录'
    $('activityUsage').textContent=log.tokens?log.tokens.toLocaleString('en-US')+' Token'+(log.partial?' · 部分':''):'用量未回报'
    actRows($('activityList'),log)
  }
}
function closeActivity(){
  if(!sideActivity)return
  sideActivity=null
  $('activityPanel').hidden=true
  $('activityList').replaceChildren()
  $('aside').hidden=!restoreFiles
}
function openActivity(log){
  if(sideActivity===log)return closeActivity()
  if(!sideActivity)restoreFiles=!$('aside').hidden
  $('aside').hidden=true
  $('activityPanel').hidden=false
  sideActivity=log
  $('activityList').replaceChildren()
  actRefresh(log)
}
function drawActivity(host,log){
  verifyActivity(log)
  if(log.status==='error'&&!log.rows.at(-1)?.evidence?.diagnostic){
    const saved=session.items.find(m=>m.kind==='error'&&m.turn===log.turn)
    if(saved)attachFailure(log,{title:actText(failureText(saved.text)),phase:'旧版执行记录',hint:'当时没有保存结构化错误字段，无法进一步判断原因。'})
  }
  const root=actElement(host,'section','actBox')
  const bar=actElement(root,'div','actBar')
  const toggle=actElement(bar,'button','actToggle')
  const bulb=actElement(toggle,'i','actLamp')
  bulb.setAttribute('aria-hidden','true')
  const title=actElement(toggle,'b','')
  const time=actElement(toggle,'span','actTime')
  const status=actElement(toggle,'span','actStatus')
  const count=actElement(toggle,'span','actCount')
  toggle.append(lucide.createElement(lucide.icons.ChevronDown))
  const side=actButton(bar,'在侧边查看执行过程','PanelRightOpen')
  const entries=actElement(root,'div','actEntries')
  entries.hidden=true
  const name=actElement(root,'div','actName')
  toggle.setAttribute('aria-expanded','false')
  toggle.onclick=()=>{
    entries.hidden=!entries.hidden
    toggle.setAttribute('aria-expanded',String(!entries.hidden))
    if(!entries.hidden){
      actRows(entries,log)
      entries.scrollTop=log===liveActivity?entries.scrollHeight:0
      root.scrollIntoView({block:'nearest'})
    }
  }
  side.onclick=()=>openActivity(log)
  activityNodes.set(log,{root,title,time,status,count,name,entries})
  actRefresh(log)
}
function actRecord(...args){return appendActivity(liveActivity,...args)}
function appendActivity(log,title,detail='',state='info',key='',evidence){
  if(!log)return
  const at=Math.max(0,Date.now()-log.start)
  const row={source:actText(log.source,110),title:actText(title,86),detail:actText(detail,420),state,at}
  if(evidence&&Object.keys(evidence).length)row.evidence=evidence
  const previous=key&&log.rows.findLast(r=>r.key===key&&r.state==='live')
  if(previous){
    row.at=previous.at
    if(state!=='live')row.span=Math.max(0,at-row.at)
    if(!row.detail)row.detail=previous.detail
    Object.assign(previous,row)
  }else{
    if(key)row.key=key.slice(0,100)
    log.rows.push(row)
    if(log.rows.length>72){log.rows.splice(1,1);log.omitted=(log.omitted||0)+1}
  }
  // Preserve a bounded page even with large command transcripts.
  if(row.evidence){
    let bytes=0
    for(let i=log.rows.length-1;i>=0;i--){
      const item=log.rows[i]
      if(!item.evidence)continue
      bytes+=JSON.stringify(item.evidence).length
      if(bytes>115000)item.evidence={note:'较早的详情已超出本轮存档上限。'}
    }
  }
  if(previous&&previous===inspectedRow)inspectActivity(log,previous)
  actRefresh(log)
}
function beginActivity(view,row=session,currentRun=current){
  const current=currentRun
  if(current.local)return
  const log={kind:'activity',turn:current.turn,start:Date.now(),source:current.source,rows:[],tokens:0,partial:false}
  row.items.push(log)
  while(row.items.length>80)row.items.shift()
  if(row===session){
  liveActivity=log
  drawActivity($('messages'),log)
  if(sideActivity)openActivity(log)
  }
  appendActivity(log,current.provider==='router'?'正在选择执行模型':'正在连接模型',view?.used?'带入历史约 '+view.used.toLocaleString('en-US')+' Token'+(view.compressed?' · 已压缩':''):'仅当前任务')
  if(row===session)$('feed').scrollTop=$('feed').scrollHeight
  return log
}
function endActivity(data,log=liveActivity,row=session){
  if(!log)return
  log.ms=data.ms??Date.now()-log.start
  log.status=data.status
  for(const row of log.rows)if(row.state==='live'){row.state='unknown';row.detail+=(row.detail?' · ':'')+'未收到结束事件'}
  appendActivity(log,states[data.status]||'执行结束',data.status==='sent'?'请在目标客户端继续查看':data.status==='completed_unverified'?'收到回复，未执行独立验收':'',
    ['error','completed_failed_acceptance'].includes(data.status)?'error':data.status==='completed_passed'?'ok':'info')
  if(data.status==='error'){
    attachFailure(log,data.diagnostic||{
      title:actText(failureText(data.error))||'执行端没有返回详细原因',
      phase:log.rows.findLast(r=>r.title.startsWith('已委派'))?.title||'执行任务',
      hint:'请检查上方最近一次操作及工具返回。'
    })
  }
  if(log===liveActivity)liveActivity=null
  verifyActivity(log,row)
  actRefresh(log)
}
function recordActivity(event,d,log=liveActivity,currentRun=current){
  const current=currentRun
  const actRecord=(...args)=>appendActivity(log,...args)
  if(!log)return
  const agent=d.agent?.startsWith('sub_')?d.agent.slice(4)+' · ':''
  if(event==='activity')actRecord(d.title,d.detail,d.state||'info',d.key?'cli'+(current.stages||0)+':'+d.key:'',d.evidence)
  if(event==='stage.start'){
    log.source=workerName(d.provider,d.model)
    actRecord('已委派 · '+(d.label||d.name||'执行'),log.source+(d.readonly?' · 只读':'')+(d.why?' · '+d.why:''))
  }
  if(event==='stage.end')actRecord('阶段结束 · '+(d.label||'执行'),(d.status==='completed_unverified'?'已收到模型回复':states[d.status]||'结束')+' · '+actTime(d.ms),d.status==='error'?'error':'info')
  if(event==='child.start')actRecord('只读子任务 · '+d.role,d.task,'live','child:'+d.agent)
  if(event==='child.end')actRecord('子任务'+(d.status==='returned'?'已返回':'未完成')+' · '+(d.agent||'').replace(/^sub_/,''),(d.tokens!=null?d.tokens+' Token · ':'')+(current.primaryChild?'返回主对话':actExcerpt(d.summary)),d.status==='returned'?'ok':'error','child:'+d.agent)
  if(event==='goal.progress')actRecord('持续目标 · '+d.title,d.note,d.state==='accepted'?'ok':'info')
  if(event==='phase.changed')actRecord('第 '+d.round+' 轮 · '+(activityPhases[d.phase]||d.phase))
  if(event==='agent.step')actRecord(agent+'请求模型 · 第 '+d.iteration+' 步',d.agent&&!agent?d.agent:'')
  if(event==='attachments.ready')actRecord('附件已就绪',d.note)
  if(event==='tool.start'||event==='tool.result'){
    const key='tool:'+d.agent+':'+(d.id||d.tool)
    actRecord(agent+(activityTools[d.tool]||d.tool),[d.tool,d.path,d.is_error?'返回错误':''].filter(Boolean).join(' · '),event==='tool.start'?'live':d.is_error?'error':'ok',key,d.evidence)
  }
  if(event==='approval.requested')actRecord('等待授权',d.reason,'live','gate:'+d.id)
  if(event==='approval.resolved')actRecord(d.approved?'已允许执行':d.timed_out?'授权超时':'已拒绝执行','',d.approved?'ok':'error','gate:'+d.id)
  if(event==='agent.steered')actRecord('已收到补充要求')
  if(event==='model.unreported'){log.partial=true;actRecord('用量未回报')}
  if(event==='model.usage'){
    const source=d.model?workerName(current.executor||current.provider,d.model):current.source
    if(d.role!=='summarizer'&&(!agent||current.primaryChild))log.source=source
    if(Number.isFinite(d.input)&&Number.isFinite(d.output))log.tokens+=d.input+d.output
    else log.partial=true
    actRecord(agent+(d.role==='summarizer'?'摘要模型返回':'模型返回'),source+' · 输入 '+(d.input??'—')+' · 输出 '+(d.output??'—')+(d.reasoning?' · 含推理 '+d.reasoning:''))
  }
}
