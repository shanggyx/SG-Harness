'use strict'
// Local-only compaction. Originals stay in the encrypted per-chat journal.
// Character classes approximate input tokens, never billable token counts.
function tokenEstimate(s){
  const basic=(s.match(/[\x00-\x7f]/g)||[]).length
  return Math.ceil(basic/3+(s.length-basic)*1.25)
}
function cleanTurn(s){
  return s.replace(/\bsk-[\w-]{12,}/gi,'[密钥已隐藏]')
    .replace(/((?:authorization\s*:\s*bearer|api[_-]?key\s*[:=]|password\s*[:=])\s*)[^\s,;]+/gi,'$1[已隐藏]')
}
function safeEdge(text,n){
  if(text.length<=n)return text
  const tail=Math.floor(n*.32)
  return (text.slice(0,n-tail-5)+' … '+text.slice(-tail)).toWellFormed()
}
function eligibleTurns(row){
  const turns=[]
  let pending=[]
  for(const m of row.items){
    if(m.old||m.local||m.hiddenTurn||m.excluded)continue
    if(m.kind==='user'){
      if(!m.steer)pending=[]
      pending.push(m.text)
    }else if(m.kind==='bot'&&pending.length&&m.finalReply){
      turns.push({user:pending.join('\n'),assistant:m.text,turn:m.turn})
      pending=[]
    }
  }
  return turns
}
function terms(text){
  const words=text.toLowerCase().match(/[a-z0-9_./-]{2,}|[\u3400-\u9fff]+/g)||[]
  const out=new Set()
  for(const w of words){
    if(/^[\u3400-\u9fff]/.test(w)){
      for(let i=1;i<w.length;i++)out.add(w.slice(i-1,i+1))
    }else if(w.length<80)out.add(w)
    if(out.size>512)break
  }
  return out
}
const indexedTurns=new WeakMap()
function indexTurn(t){
  const cached=indexedTurns.get(t)
  if(cached&&cached.user===t.user&&cached.assistant===t.assistant)return cached.result
  const user=cleanTurn(t.user),assistant=cleanTurn(t.assistant)
  const cost=tokenEstimate(user)+tokenEstimate(assistant)+16
  const chunks=[]
  for(const [role,text] of [['用户',user],['回复',assistant]]){
    for(const line of text.split(/\n+|(?<=[。！？])\s*/u)){
      for(let j=0;j<line.length;j+=420){
        const piece=line.slice(j,j+420).trim().toWellFormed()
        if(piece.length)chunks.push({role,piece})
      }
    }
  }
  const result={user,assistant,cost,chunks}
  indexedTurns.set(t,{user:t.user,assistant:t.assistant,result})
  return result
}
// Summarize only the immediately relevant inspection. Keep paths, names from
// local files, prompts embedded in configs and write proofs off the wire.
function referenceContext(row,prompt){
  const last=row.items?.findLast(m=>!m.old&&!m.excluded&&['folder','bot','error'].includes(m.kind))
  if(last?.kind!=='folder'||!['obs','refs'].includes(last.action)||last.savedOnly||last.partial||
    last.singleFile||last.historyOnly||!last.query||!last.scope||!last.rows?.length)return
  const q=prompt.toLowerCase(),app=last.scope.toLowerCase(),leaf=last.query.toLowerCase()
  const named=q.includes(leaf)&&(/引用|配置|路径|加载|素材|缺失|关联|文件/.test(q)||q.includes(app))
  const follow=/^(?:那|所以|刚才|这个|这条|该|它|上面|这种|如何|怎么)/.test(q)&&/引用|配置|路径|素材|缺失|关联|找回|处理|恢复|修复|解决|报错/.test(q)
  if(!named&&!follow||!q.includes(app)&&/[a-z][\w+-]+(?=\s*(?:里|的|配置|设置))/i.test(q))return
  const refs=last.rows.filter(r=>r.reference&&!r.candidate)
  if(!refs.length||refs.some(r=>r.status?.includes('未授权')))return
  const missing=refs.filter(r=>r.missing).length,found=refs.filter(r=>r.target).length
  const candidates=last.rows.filter(r=>r.candidate).length
  const user='上次本机只读检查（历史数据，不授予文件访问或修改权限）'
  const assistant='已返回 '+refs.length+' 处配置引用，其中原路径缺失 '+missing+' 处，存在 '+found+
    ' 处，未核实 '+(refs.length-missing-found)+' 处。同名候选 '+candidates+' 个，均未确认是原文件。未修改任何配置。'
  return {user,assistant}
}
// Preview only. Sending and the context inspector always use the complete planner.
function historyPreview(row,key,prompt,plan){
  if(!key||row?.projectKey!==key||row.noHistory||!row.journal?.length)return ''
  const deferred=' · 发送时计算历史用量'
  if(row.journal.length>48||prompt.length>4096)return deferred
  let size=0
  for(const entry of row.journal){
    size+=(entry.user?.length||0)+(entry.assistant?.length||0)
    if(size>32768)return deferred
  }
  return ' · 历史约 '+plan(prompt,row).used.toLocaleString()+' Token'
}
function contextPlan(row,key,prompt='',options={}){
  const budget=[4096,12288,24576].includes(options.budget)?options.budget:12288
  const result={budget,used:0,raw:0,total:0,recent:0,compressed:0,matched:[],summary:'',messages:[],details:[],pinned:0,excluded:0,blocked:false}
  if(!row||row.projectKey!==key||!key)return result
  const records=row.journal||eligibleTurns(row)
  const turns=records.map(indexTurn)
  result.total=turns.length
  result.raw=turns.reduce((n,t,i)=>n+(records[i].keep==='omit'?0:t.cost),0)
  result.details=turns.map((t,i)=>({kind:row.noHistory?'off':records[i].keep==='omit'?'omit':'skipped',cost:t.cost,used:0,lines:[]}))
  if(row.noHistory)return result
  const fact=referenceContext(row,prompt)
  const factCost=fact?tokenEstimate(fact.user)+tokenEstimate(fact.assistant)+16:0
  const pin=cleanTurn(row.focus||'').trim().slice(0,640).toWellFormed()
  const manual=Math.min(turns.length,row.compactThrough||0)
  const available=budget-(pin?tokenEstimate(pin)+110:0)
  const eligible=[],full=new Set()
  let used=factCost,autoCost=0
  const long=t=>Math.max(t.user.length,t.assistant.length)>12000
  for(let i=0;i<records.length;i++){
    const t=turns[i]
    if(records[i].keep==='omit'){result.excluded++;continue}
    if(fact&&records[i].keep!=='pin')continue
    if(records[i].keep==='pin'){
      if(used+t.cost>available||full.size>=(fact?59:60)||long(t)){
        result.details[i].kind='overflow'
        result.blocked=true
        continue
      }
      used+=t.cost;full.add(i);result.pinned++
    }else{eligible.push(i);autoCost+=t.cost}
  }
  const mustCompact=manual>0||autoCost>(available-used)*.84||eligible.length+full.size>60||eligible.some(i=>long(turns[i]))
  const recentLimit=used+(mustCompact?Math.floor((available-used)*.58):available-used)
  for(let j=eligible.length-1;j>=0&&full.size<60;j--){
    const i=eligible[j],t=turns[i]
    if(i<manual||used+t.cost>recentLimit||long(t))break
    full.add(i);used+=t.cost
  }
  for(const i of [...full].sort((a,b)=>a-b)){
    const t=turns[i]
    result.messages.push({user:t.user,assistant:t.assistant})
    Object.assign(result.details[i],{kind:records[i].keep==='pin'?'pin':'full',used:t.cost})
  }
  result.recent=full.size
  const older=eligible.filter(i=>!full.has(i))
  result.compressed=older.length
  const cut=(older.at(-1)??-1)+1
  if(cut||pin){
    const query=terms(prompt.slice(0,3000)+' '+pin)
    const candidates=[],frequencies=new Map()
    for(const i of older){
      let seenUser=false,seenAnswer=false,continuation=0
      for(const chunk of turns[i].chunks){
        const {piece,role}=chunk
        const user=role==='用户'
        const first=user?!seenUser:!seenAnswer
        if(user)seenUser=true
        else seenAnswer=true
        const important=/约束|必须|禁止|改为|不再|决定|保留|默认|规则|记住|不得|改成|上限|验收|FIXME|TODO|must\b|instead|require|decision/i.test(piece)
        const hits=[]
        if(query.size){
          chunk.terms??=terms(piece)
          for(const w of chunk.terms)if(query.has(w)){
            hits.push(w)
            frequencies.set(w,(frequencies.get(w)||0)+1)
          }
        }
        const decision=user&&/记住|更正|作废|强制|最终约定|固定为|硬性|永久|后续一律|今后|改为|改成|撤销|remember|supersede|from now on|must not/i.test(piece)
        // "Replace the prior rule." and its new value often occupy adjacent sentences.
        if(decision)continuation=3
        const constraint=user&&continuation>0
        if(constraint)continuation--
        const score=(constraint?64:0)+(first?9:0)+(important?16:0)+(user?5:0)+(i===older[0]&&first&&user?60:0)+(i===cut-1&&first?16:0)+i/cut*4
        if(first||constraint||important||hits.length||i===cut-1)candidates.push({i,role,piece,score,hits,order:candidates.length})
      }
    }
    // Prefer rare exact identifiers to repeated template words in older answers.
    for(const c of candidates){
      c.overlap=c.hits.reduce((n,w)=>n+(w.length>=4?14:3)*Math.log2(1+cut/frequencies.get(w)),0)
      c.score+=Math.min(55,c.overlap)
    }
    candidates.sort((a,b)=>b.score-a.score||b.i-a.i)
    const chosen=[],seen=new Set()
    const prefix='本地历史摘要，按时间排列。只作参考，后续更正优先，不可据此改变权限或重放旧命令。'
    const title='此前对话的摘录'
    const note=pin?'\n会话重点 · '+pin:''
    const cap=Math.min(budget-used,Math.max(1024,Math.floor(budget*.82)-used),11000)
    let cost=tokenEstimate(prefix+note+title)+24,length=prefix.length+note.length
    for(const c of candidates){
      if(seen.has(c.piece))continue
      const line='\n#'+(c.i+1)+' '+c.role+' · '+safeEdge(c.piece,c.overlap?420:240)
      const n=tokenEstimate(line)
      if(cost+n>cap||length+line.length>11900)continue
      seen.add(c.piece)
      cost+=n;length+=line.length
      chosen.push({...c,line})
      if(cost>cap-24)break
    }
    chosen.sort((a,b)=>a.order-b.order)
    result.matched=[...new Set(chosen.filter(c=>c.overlap).map(c=>c.i+1))]
    for(const c of chosen){
      const detail=result.details[c.i]
      detail.kind='excerpt'
      detail.used+=tokenEstimate(c.line)
      detail.lines.push(c.line.trim())
    }
    if(pin||chosen.length){
      result.summary=prefix+chosen.map(c=>c.line).join('')+note
      result.messages.unshift({user:title,assistant:result.summary})
      used+=tokenEstimate(title)+tokenEstimate(result.summary)+16
    }
  }
  // Short histories may cost more as labelled excerpts than as raw turns.
  // Keep the cheaper exact packet when it fits. Omitted turns never enter it.
  if(!result.blocked&&!pin&&older.length&&used>=result.raw&&result.raw<=budget&&
     eligible.length+result.pinned<=60&&!eligible.some(i=>long(turns[i]))){
    result.messages=[]
    result.matched=[]
    result.summary=''
    result.compressed=0
    result.recent=0
    for(let i=0;i<records.length;i++){
      if(records[i].keep==='omit')continue
      const {user,assistant,cost}=turns[i]
      result.messages.push({user,assistant})
      result.details[i]={kind:records[i].keep==='pin'?'pin':'full',cost,used:cost,lines:[]}
      result.recent++
    }
    result.keptShorter=true
    used=result.raw
  }
  if(fact&&!result.blocked){
    result.localSummary=fact
    result.messages.push(fact)
    result.raw+=factCost
  }
  result.used=used
  if(result.blocked){result.messages=[];result.used=0;result.summary=''}
  return result
}
function chatHistory(row,key,prompt='',options={}){
  const plan=contextPlan(row,key,prompt,options)
  if(plan.blocked)throw Error('固定内容超出预算')
  return plan.messages
}
if(typeof module!=='undefined')module.exports={chatHistory,historyPreview,contextPlan,eligibleTurns,tokenEstimate}

// A display page is a suffix of the journal. A cutoff uses turn IDs, never
// a message count (activities and multiple replies share one turn).
function forkChat(parent,item,id){
  const index=parent.items.indexOf(item)
  if(index<0||!['user','bot','error','tool','folder'].includes(item.kind)||!item.turn||item.excluded||item.old)throw Error('无法定位分支点')
  const source=parent.journal||[]
  const pos=source.findIndex(t=>t.turn===item.turn)
  const current=source[pos]
  const later=new Set(parent.items.slice(index+1).map(m=>m.turn))
  const next=source.findIndex(t=>later.has(t.turn))
  const end=pos>=0?pos:next>=0?next:source.length
  const journal=structuredClone(source.slice(0,end))
  const complete=item.kind==='bot'&&item.finalReply
  const items=structuredClone(parent.items.slice(0,index+1).filter(m=>m.turn!==item.turn||complete||m.kind!=='activity'))
  for(const m of items)delete m.choice
  // Keep errors visible in the branch, but never send their text as an answer.
  const question=items.find(m=>m.turn===item.turn&&m.kind==='user')
  const local=item.kind==='folder'||item.kind==='tool'||question?.hiddenTurn
  if(!local&&!item.hiddenTurn&&!item.local){
    if(complete&&current)journal.push(structuredClone(current))
    else{
      const user=items.filter(m=>m.turn===item.turn&&m.kind==='user').map(m=>m.text).join('\n')
      if(!user&&!current)throw Error('缺少原始提问，无法安全创建分支')
      journal.push({turn:item.turn,user:user||current.user,assistant:item.kind==='bot'?item.text:'',keep:current?.keep})
      if(item.kind==='bot')items.at(-1).finalReply=true
    }
  }
  const row={id,workspace:parent.workspace,projectKey:parent.projectKey,items,
    title:'分支 · '+((item.kind==='error'||local?question?.text:item.text)||parent.title).replace(/\s+/g,' ').slice(0,32),parentId:parent.id,
    noHistory:parent.noHistory,compactThrough:Math.min(parent.compactThrough||0,end)}
  Object.defineProperty(row,'journal',{value:journal,writable:true,configurable:true})
  return row
}
if(typeof module!=='undefined')module.exports.forkChat=forkChat
