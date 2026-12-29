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
function exchangeText(value){
  return cleanTurn(String(value||'')).replace(/\b(?:github_pat_|gh[pousr]_)\w+|Bearer\s+\S+|data:[^,\s]{0,128};base64,[\w+/=-]+/gi,'[已隐藏]')
    .replace(/(?:password|token|secret|api[_-]?key|cookie)["']?\s*[:=]\s*.+/gi,'[已隐藏]')
    .replace(/https?:\/\/\S+[@?]\S+/ig,'[链接]')
}
// Reconstruct the same labels for archived clients that only stored ERROR and the public tool failure.
function readOutcome(row){
  const e=row.evidence
  if(e?.tool!=='read_file')return ''
  if(e.status==='DENIED'||e.problem==='denied'||/permission check failed|user denied permission/i.test(e.failure))return '拒绝访问'
  if(e.problem==='missing_file'||/file does not exist|no such file|ENOENT|文件不存在/i.test(e.failure))return '文件不存在'
  if(e.problem==='permission'||/access denied|permission denied|拒绝访问/i.test(e.failure))return '权限不足'
  return row.state==='ok'?'读取成功':row.state==='error'?'读取失败':''
}
function readLabel(row){
  const result=readOutcome(row)
  if(!result)return row.detail
  const fields=row.evidence.fields||{}
  const path=fields['文件路径']||fields['路径']||fields['文件名']
  return [result,path?.split(/[\\/]/).pop()||'read_file'].join(' · ')
}
function readSummary(rows){
  const counts=new Map()
  for(const r of rows){
    const label=readOutcome(r)
    if(label)counts.set(label,(counts.get(label)||0)+1)
  }
  return Array.from(counts,([label,n])=>label+' '+n+' 次').join('，')
}
function inspectExchange(body,log,row){
  const e=row.evidence||{},rows=log.rows,index=rows.indexOf(row)
  const isModel=r=>r.title.endsWith('模型返回')||r.title==='用量未回报'
  const isTool=r=>r.evidence?.tool||r.evidence?.command||r.key?.startsWith('tool:')||/^工具(完成|失败|返回)|^调用工具/.test(r.title)
  const stage=r=>r.title.startsWith('已委派')
  const start=rows.findLastIndex((r,i)=>i<=index&&stage(r))
  const end=rows.findIndex((r,i)=>i>index&&stage(r))
  const group=rows.slice(Math.max(0,start),end<0?rows.length:end)
  const request=group.find(r=>r.evidence?.request)?.evidence.request
  const messages=session.items.filter(m=>log.turn&&m.turn===log.turn)
  const task=request?.task||messages.find(m=>m.kind==='user')?.text
  function say(title,text,cls=''){
    if(!text)return
    actElement(body,'h4','',title)
    actElement(body,'div','exchangeText '+cls,exchangeText(text))
  }
  function facts(items){
    const list=actElement(body,'dl','failureFacts')
    for(const [name,value] of Object.entries(items)){
      if(value==null||value==='')continue
      actElement(list,'dt','',name)
      actElement(list,'dd','',String(value))
    }
    if(!list.childElementCount)list.remove()
  }
  if(isTool(row)){
    const name=e.tool||row.detail?.split(' · ')[0]||row.title
    actElement(body,'h4','','模型 → 工具')
    facts({'工具':name,'步骤编号':e.index,'执行状态':e.status||({error:'失败',ok:'完成',live:'执行中'})[row.state],
      '工具耗时':Number.isFinite(e.seconds)?actTime(e.seconds*1000):null,...e.fields})
    if(!e.fields&&!e.command&&!e.pattern&&!e.paths?.length&&!e.changes?.length)
      say('调用参数','这条记录没有可展示的调用参数。','muted')
    const outcome=readOutcome(row)
    if(outcome==='拒绝访问')say('访问限制','执行端未获准读取此文件。此记录不能证明文件缺失。','failed')
    if(outcome==='文件不存在')say('查找范围','仅确认本次请求的路径没有该文件。','muted')
    if(e.failure)say('工具 → 模型 · 错误信息',e.failure,'failed')
    else if(!e.output&&!e.reason&&!e.changes?.length){
      say('工具 → 模型',row.state==='live'?'正在等待工具返回。':row.state==='error'?'只记录了调用失败，缺少具体错误，无法确认原因。':'没有可展示的返回内容。','muted')
    }
    return true
  }
  if(e.speech){say('模型 → 会话 · 进度说明',e.speech);return true}
  const model=isModel(row),summary=row===rows.at(-1)&&!!log.status||row.title.startsWith('阶段结束')
  if(!model&&!summary&&!e.request&&!stage(row)&&!row.title.endsWith('已连接')&&!row.title.includes('已接收任务')&&index!==0&&!row.title.includes('请求模型'))return false
  if(!model&&row.detail&&!e.request&&!e.diagnostic)say('步骤说明',row.detail,'muted')
  if(model||summary){
    const summaryText=readSummary(group)
    if(summaryText)say('本阶段文件读取',summaryText)
    const facts=group.findLast(r=>r.evidence?.diagnostic)?.evidence.diagnostic.facts
    if(facts?.['result.status']==='SUCCESS'&&facts['result.response']&&facts['result.response']!=='有正文')
      say('返回状态','客户端正常结束，但没有可显示的正文。输出 Token 包括工具调用或推理，不能证明任务完成。','muted')
  }
  say(request?'SG Harness → 执行端 · 本轮任务':'本轮用户要求',task,'request')
  if(request){
    const context=actElement(body,'details','exchangeContext')
    const history=request.history||[]
    const permission=request.readonly?'只读':request.permission==='full'?'完全访问':'默认权限'
    actElement(context,'summary','',[permission,'历史消息 '+(history.length+(request.omitted||0))+' 条',request.notes?'已带入偏好与记忆':''].filter(Boolean).join(' · '))
    if(request.omitted)actElement(context,'p','','较早的 '+request.omitted+' 条消息未保存在这份详情中。')
    for(const m of history){
      actElement(context,'b','',m.role==='user'?'用户':'模型')
      actElement(context,'div','',m.text)
    }
    if(!history.length)actElement(context,'p','','本次请求没有带入历史对话。')
  }
  const calls=group.filter(isModel)
  const response=model?row:summary?calls.at(-1):null
  const answer=response?.evidence?.exchange
  if(response){
    let text=answer?.reply
    if(!answer&&rows.filter(isModel).length===1&&!log.omitted){
      const visible=messages.filter(m=>m.kind==='bot')
      if(visible.length===1)text=visible[0].text
    }
    if(text)say(answer?.continues?'模型 → 执行端 · 伴随调用的正文':'模型 → 会话 · 返回正文',text)
    else say('模型返回',answer?.tools?.length?'模型请求了工具调用，本步未提供文字回答。':!log.status?'正在等待可显示的正文。':'此记录没有可关联的公开正文。输出用量可能包含工具调用或推理。','muted')
    if(answer?.tools?.length)say('模型请求调用',answer.tools.join('、'))
  }
  if(response||row.title.includes('请求模型')){
    const related=group.filter(r=>isTool(r)||r.evidence?.speech)
    if(related.length){
      actElement(body,'h4','','本阶段的工具与进度 · 点击查看详情')
      for(const r of related){
        const link=actElement(body,'button','exchangeLink')
        link.type='button'
        link.dataset.state=r.state
        actElement(link,'b','',r.title)
        actElement(link,'span','',readLabel(r))
        link.append(lucide.createElement(lucide.icons.ChevronRight))
        link.onclick=()=>{
          inspectActivity(log,r)
          const back=actElement(body,'button','exchangeBack','← 返回上一步详情')
          back.type='button'
          back.onclick=()=>inspectActivity(log,row)
          body.prepend(back)
        }
      }
    }
  }
  if(response){
    if(answer){
      actElement(body,'h4','','调用信息')
      const finish={stop:'正常结束',length:'达到输出上限',tool_calls:'请求工具',content_filter:'内容过滤'}
      facts({'结束原因':finish[answer.finish]||answer.finish,'输入 Token':answer.input,'输出 Token':answer.output,
        '其中推理 Token':answer.reasoning,'缓存命中 Token':answer.cached,'首次响应':Number.isFinite(answer.ttft)?actTime(answer.ttft):null})
    }else say('用量记录',response.detail,'muted')
  }
  return true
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
  if(!inspectExchange(body,log,row)&&!row.evidence)block('步骤说明',row.detail||(row.state==='error'?'客户端没有提供更多失败信息。':''))
  block('搜索内容',e.pattern)
  if(!e.changes?.length)block(e.command?'命令中识别的文件':e.pattern?'匹配文件':'路径',e.paths?.join('\n'))
  block('工作目录',e.cwd)
  block('执行命令',e.command)
  for(const c of e.changes||[])activityDiff(body,c)
  block(e.command?'命令输出':'工具 → 模型 · 返回内容',e.output)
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
    const summary=[e?.command?[method,actText(e.command,125)].filter(Boolean).join(' · '):readLabel(row),Number.isInteger(e?.exit)?'退出码 '+e.exit:'',e?.changes?.some(c=>c.diff)?'查看差异':''].filter(Boolean)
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
  if(row.evidence)boundActivity(log)
  if(previous&&previous===inspectedRow)inspectActivity(log,previous)
  actRefresh(log)
}
function boundActivity(log){
    let bytes=0
    for(let i=log.rows.length-1;i>=0;i--){
      const item=log.rows[i]
      if(!item.evidence)continue
      bytes+=JSON.stringify(item.evidence).length
      if(bytes>115000)item.evidence={note:'较早的详情已超出本轮存档上限。'}
    }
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
  if(event==='model.request'){
    actRecord('本轮任务',actText(d.task,90),'info','',{request:d})
  }
  if(event==='agent.message'&&d.content){
    const recent=log.rows.slice(log.rows.findLastIndex(r=>r.title.startsWith('已委派')||r.title.startsWith('阶段结束')||r.title==='本轮任务')+1)
    const target=recent.findLast(r=>r.evidence?.exchange?.agent===(d.agent||''))
    const exchange=target?.evidence.exchange
    const text=exchangeText(d.content)
    const reply=text.length>40000?text.slice(0,14000)+'\n… 中间内容已截断 …\n'+text.slice(-25000):text
    if(exchange&&!exchange.reply){
      Object.assign(exchange,{reply,continues:!!d.has_tool_calls})
      boundActivity(log)
      if(inspectedRow===target)inspectActivity(log,target)
    }else{
      actRecord(agent+'模型返回','未关联到用量报告','info','',{exchange:{agent:d.agent||'',reply,continues:!!d.has_tool_calls}})
    }
  }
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
  if(event==='approval.requested'){
    const ask=d.kind==='question'
    actRecord(ask?'等待回答':'等待授权',ask?d.title:d.reason,'live','gate:'+d.id)
  }
  if(event==='approval.resolved'){
    if(d.kind==='question'){
      const title=d.stopped?'已停止回答':d.timed_out?'回答超时':'已回答'
      const question=log.rows.find(r=>r.key==='gate:'+d.id)?.detail
      actRecord(title,[question,d.answer].filter(Boolean).join(' · '),d.answer?'ok':'info','gate:'+d.id)
    }else actRecord(d.approved?'已允许执行':d.timed_out?'授权超时':'已拒绝执行','',d.approved?'ok':'error','gate:'+d.id)
  }
  if(event==='agent.steered')actRecord('已收到补充要求')
  if(event==='model.unreported'){log.partial=true;actRecord('用量未回报','','info','',{exchange:{agent:d.agent||''}})}
  if(event==='model.usage'){
    const source=d.model?workerName(current.executor||current.provider,d.model):current.source
    if(d.role!=='summarizer'&&(!agent||current.primaryChild))log.source=source
    if(Number.isFinite(d.input)&&Number.isFinite(d.output))log.tokens+=d.input+d.output
    else log.partial=true
    actRecord(agent+(d.role==='summarizer'?'摘要模型返回':'模型返回'),source+' · 输入 '+(d.input??'—')+' · 输出 '+(d.output??'—')+(d.reasoning?' · 含推理 '+d.reasoning:''),
      'info','',{exchange:{agent:d.agent||'',input:d.input,output:d.output,cached:d.cached,ttft:d.ttft,reasoning:d.reasoning,
        tools:d.tools?.map(t=>actText(t,80)).slice(0,32),finish:actText(d.finish,70)}})
  }
}
