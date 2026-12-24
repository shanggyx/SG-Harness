'use strict'
function usageSummary(rows){
  const times=rows.map(r=>r.ms).filter(Number.isFinite).sort((a,b)=>a-b)
  const percentile=q=>times[Math.ceil(q*times.length)-1]
  const entries=r=>r.calls?.length?r.calls:[{
    source:r.stages>1?'多阶段任务':r.source,
    input:r.requests?r.input:null,output:r.requests?r.output:null,cached:r.known?r.cached:null
  }]
  const calls=rows.flatMap(entries)
  const sum=(arr,key)=>arr.reduce((n,c)=>n+c[key],0)
  const metered=c=>Number.isFinite(c.input)&&Number.isFinite(c.output)
  const measured=calls.filter(metered)
  const hasCache=c=>Number.isFinite(c.cached)&&c.input>0&&c.cached>=0&&c.cached<=c.input
  const known=calls.filter(hasCache)
  const verified=rows.filter(r=>['completed_passed','completed_failed_acceptance'].includes(r.status))
  const groups=new Map()
  for(const r of rows){
    for(const c of entries(r)){
      const name=c.source||r.source||r.executor||r.provider
      if(!groups.has(name))groups.set(name,{name,tasks:new Set(),input:0,output:0,measured:0,knownInput:0,cached:0})
      const g=groups.get(name)
      g.tasks.add(r)
      if(metered(c)){g.input+=c.input;g.output+=c.output;g.measured++}
      if(hasCache(c)){g.knownInput+=c.input;g.cached+=c.cached}
    }
  }
  const complete=rows.filter(r=>r.calls?.length?r.calls.every(metered)&&!r.partial:r.requests&&metered(r)).length
  return {count:rows.length,complete,reported:measured.length,
    input:sum(measured,'input'),output:sum(measured,'output'),cached:sum(known,'cached'),knownInput:sum(known,'input'),
    p50:percentile(.5),p95:percentile(.95),errors:rows.filter(r=>r.status==='error').length,
    verified:verified.length,passed:verified.filter(r=>r.status==='completed_passed').length,
    groups:[...groups.values()].sort((a,b)=>b.input+b.output-a.input-a.output)}
}
function usageFilter(rows,kind,days,now=Date.now()){
  const start=new Date(now)
  start.setHours(0,0,0,0)
  start.setDate(start.getDate()-Number(days)+1)
  return rows.filter(r=>(kind==='all'||(kind==='router')===(r.provider==='router'))&&(!Number(days)||r.at>=start.getTime()))
}
if(typeof module!=='undefined')module.exports={usageSummary,usageFilter}
else installUsage()
function installUsage(){
  const number=n=>Number.isFinite(n)?n.toLocaleString('en-US'):'—'
  const ratio=(a,b)=>b?(100*a/b).toFixed(2)+'%':'—'
  const time=ms=>Number.isFinite(ms)?duration(ms):'—'
  const label=value=>labels[value]||value||'未记录'
  const put=(parent,tag,cls='',text)=>{
    const n=document.createElement(tag)
    n.className=cls
    if(text!=null)n.textContent=text
    parent.append(n)
    return n
  }
  let filter='all',page='models',rows=[],limit=10
  function render(){
    const chosen=usageFilter(rows,filter,$('period').value)
    const s=usageSummary(chosen)
    const total=s.input+s.output
    const main=$('usageBody')
    main.replaceChildren()
    main.scrollTop=0
    for(const b of document.querySelectorAll('[data-kind]'))b.setAttribute('aria-pressed',String(b.dataset.kind===filter))
    for(const b of document.querySelectorAll('[data-report]'))b.setAttribute('aria-pressed',String(b.dataset.report===page))
    $('usageTabs').hidden=!s.count
    $('usageNote').hidden=!s.count
    $('usageOverview').hidden=!s.count
    if(!s.count){
      put(main,'div','noUsage',rows.length?'该范围没有记录，试试其他时间或连接。':'完成第一轮对话后，这里会显示用量和耗时。')
      return
    }
    $('tokenTotal').textContent=s.reported?number(total):'—'
    $('tokenIn').textContent=s.reported?number(s.input):'—'
    $('tokenOut').textContent=s.reported?number(s.output):'—'
    $('tokenRing').style.setProperty('--share',total?ratio(s.input,total):'0%')
    $('tokenRing').classList.toggle('blank',!total)
    $('cacheRate').textContent=ratio(s.cached,s.knownInput)
    $('cacheBase').textContent=s.knownInput?number(s.cached)+' / '+number(s.knownInput)+' 输入':'暂无缓存数据'
    $('taskN').textContent=number(s.count)
    $('errorN').textContent='执行错误 '+s.errors+' 次'
    $('median').textContent=time(s.p50)
    $('tail').textContent='P95  '+time(s.p95)
    $('passN').textContent=ratio(s.passed,s.verified)
    $('verifiedN').textContent=s.verified?s.passed+' / '+s.verified+' 已验收':'暂无验收结论'
    $('coverage').textContent='完整用量 '+s.complete+' / '+s.count+' 次'
    if(page==='models'){
      const grid=put(main,'div','usageGrid')
      for(const name of ['执行模型','任务','输入','输出','缓存命中','Token 占比'])put(grid,'span','usageHead',name)
      for(const g of s.groups){
        const name=label(g.name)
        const cell=put(grid,'div','modelCell')
        const parts=name.split(' · ')
        put(cell,'b','',parts.at(-1)).title=name
        if(parts.length>1)put(cell,'small','',parts.slice(0,-1).join(' · '))
        put(grid,'span','',g.tasks.size)
        put(grid,'span','',g.measured?number(g.input):'—')
        put(grid,'span','',g.measured?number(g.output):'—')
        put(grid,'span','',ratio(g.cached,g.knownInput))
        const share=put(grid,'div','shareMeter')
        if(g.measured&&total){
          const frac=ratio(g.input+g.output,total)
          put(put(share,'span'),'i').style.width=frac
          put(share,'b','',frac)
        }else share.textContent='—'
      }
    }else{
      const recent=chosen.slice().reverse()
      for(const r of recent.slice(0,limit)){
        const detail=put(main,'details','usageRun'),summary=put(detail,'summary')
        const line=put(summary,'div','modelCell')
        const source=new Set((r.calls||[]).map(c=>c.source))
        put(line,'b','',source.size>1?source.size+' 个执行模型':label(r.source||r.executor||r.provider))
        const when=r.at?new Date(r.at).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}):'旧版记录'
        put(line,'small','',when+'　'+(r.provider==='router'?(r.autoDispatch?'自动委派':'路由派发'):'直连')+(Number.isInteger(r.contextTurns)?'　接续 '+r.contextTurns+' 轮':''))
        put(summary,'span',r.status==='error'?'runError':'',states[r.status]||'未记录')
        put(summary,'span','',time(r.ms))
        const usage=usageSummary([r])
        put(summary,'b','',usage.reported?number(usage.input+usage.output)+' Token':'用量未返回')
        put(summary,'span','expand','⌄')
        if(r.historyTokens!=null&&r.contextTurns){
          put(detail,'small','historyHint','可接续 '+r.contextTurns+' 轮 · 压缩 '+r.compressed+' 轮 · 已发送历史约 '+number(r.historyTokens)+' Token')
        }
        const list=put(detail,'div','callList')
        const parts=r.calls?.length?r.calls:[{source:'任务汇总',input:r.requests?r.input:null,output:r.requests?r.output:null,cached:r.known?r.cached:null,ttft:r.ttft}]
        parts.forEach((c,i)=>{
          const el=put(list,'div')
          put(el,'span',c.failed?'runError':'',(i+1)+'　'+label(c.source)+(c.failed?' · 请求失败，未回报用量':''))
          for(const text of ['输入 '+number(c.input),'输出 '+number(c.output),'缓存 '+number(c.cached),'首次响应 '+(Number.isFinite(c.ttft)?time(c.ttft):parts.length===1&&!c.failed&&Number.isFinite(r.firstReply)?time(r.firstReply):'null')])put(el,'span','',text)
        })
      }
      if(recent.length>limit)put(main,'button','moreUsage','加载更多').onclick=()=>{limit+=20;render()}
    }
  }
  for(const b of document.querySelectorAll('[data-kind]'))b.onclick=()=>{filter=b.dataset.kind;limit=10;render()}
  for(const b of document.querySelectorAll('[data-report]'))b.onclick=()=>{page=b.dataset.report;render()}
  $('period').onchange=()=>{limit=10;render()}
  $('insights').onclick=()=>{
    rows=JSON.parse(privateHistory.getItem('runs')||'[]').slice(-200)
    limit=10
    render()
    $('usageNote').open=false
    $('stats').showModal()
    $('stats').scrollTop=0
  }
}
