'use strict'
// All views project the same row objects. Only IDs and workspace paths are saved
// as preferences. A group reorder changes just its slots in the shared order.
function sidebarModel(rows,state,folders=[]){
  const byId=new Map(rows.map(row=>[row.id,row]))
  const order=new Set(state.order||[])
  const sorted=rows.filter(r=>!order.has(r.id))
  for(const id of order)if(byId.has(id))sorted.push(byId.get(id))
  const paths=new Set([...rows.map(row=>row.workspace),...folders])
  const manual=new Set((state.projectOrder||[]).filter(p=>paths.has(p)))
  const groups=new Map([...paths].filter(p=>!manual.has(p)).concat([...manual]).map(p=>[p,[]]))
  for(const row of sorted){
    const path=row.workspace
    groups.get(path).push(row)
  }
  const pinned=new Set(state.pins||[])
  return {sorted,groups,pinned:sorted.filter(r=>pinned.has(r.id))}
}
function sidebarMove(all,group,from,to,after){
  const ids=group.map(r=>r.id)
  if(from===to||!ids.includes(from)||!ids.includes(to))return
  const scope=new Set(ids)
  ids.splice(ids.indexOf(from),1)
  ids.splice(ids.indexOf(to)+Number(after),0,from)
  let i=0
  return all.map(r=>scope.has(r.id)?ids[i++]:r.id)
}
if(typeof module!=='undefined')module.exports={sidebarModel,sidebarMove}

function createChatSidebar(state){
  const list=$('history'),menu=$('chatMenu')
  for(const key of ['pins','projects','collapsed','order','projectOrder'])state[key]??=[]
  const icon=name=>lucide.createElement(lucide.icons[name])
  const el=(parent,tag,cls,text)=>{
    const node=document.createElement(tag)
    node.className=cls
    if(text)node.textContent=text
    parent.append(node)
    return node
  }
  const btn=(parent,cls,label,action,glyph)=>{
    const b=el(parent,'button',cls)
    b.title=label
    b.setAttribute('aria-label',label)
    if(glyph)b.append(icon(glyph))
    b.onclick=action
    return b
  }
  function commit(top=false){
    if(menu.matches(':popover-open'))menu.hidePopover()
    privateHistory.setItem('preferences',JSON.stringify([prefs]))
    render()
    if(top)$('navScroll').scrollTop=0
  }
  function toggle(key,id,top=false){
    state[key]=state[key].includes(id)?state[key].filter(x=>x!==id):[id,...state[key]]
    commit(top)
  }
  $('recentMode').onclick=()=>{state.grouped=false;commit(true)}
  $('projectMode').onclick=()=>{state.grouped=true;commit(true)}
  $('resetOrder').onclick=()=>{state.order=[];state.projectOrder=[];commit(true);toast('已恢复最近优先')}
  async function copyAbsolute(path,row){
    try{
      await call('copyMessage',{text:path+(row?'#sg-harness-'+row.id:'')})
      toast('已复制绝对路径')
    }catch(e){failed(e)}
  }
  async function copyLocation(path,row){
    try{
      const {relative,absolute}=await call('workspacePath',{from:workspace,to:path})
      await call('copyMessage',{text:relative+(row?'#sg-harness-'+row.id:'')})
      toast(absolute?'跨盘，已复制绝对路径':'已复制相对路径')
    }catch(e){failed(e)}
  }
  async function remove(row,project=false){
    const targets=project?historyRows.filter(r=>r.workspace===row.workspace):[row]
    const inputs=()=>project?projectInputs.entries().filter(x=>x.workspace===row.workspace):[]
    const stored=inputs()
    const blocked=()=>!ready||switchingChat||window.uploading||inputs().length!==stored.length||
      stored.some(x=>!inputs().includes(x))||
      targets.some(r=>liveRuns.has(r)||outbox.dispatching(r)||!historyRows.includes(r))
    if(blocked())return toast('请先结束相关会话任务，再删除')
    const affected=()=>targets.includes(session)||stored.some(x=>x.id===session.id)
    const active=affected()
    const draft=stored.length||active&&($('input').value||queuedAssets.length)
    const count=targets.reduce((n,r)=>n+(r.waiting?.length||0),0)
    const message=(project?'将永久删除此项目下的 '+targets.length+' 条会话，包括所有版本和上下文。':'将从会话、项目和置顶区永久删除这段聊天的所有版本、未发回复和上下文。')+
      '无法撤销。磁盘上的项目文件、目标、附件和用量记录会保留。'+(count?'同时删除 '+count+' 条待发或定时消息。':'')+
      (draft?'未发送的内容也会清空。':'')
    if(!await consent(project?'删除项目和所有会话？':'删除这条会话？',message+'\n'+(project?'':row.title+'\n')+row.workspace,'永久删除',true))return
    if(blocked()||active!==affected()||project&&historyRows.some(r=>r.workspace===row.workspace&&!targets.includes(r)))return toast('会话状态已变化，请重试')
    switchingChat=true
    const ids=[...targets,...stored].map(r=>r.id)
    try{
      const rows=historyRows.filter(r=>!targets.includes(r))
      const pages=rows.filter(r=>!r.paged).map(displayPage)
      const index=rows.map(({items,...r})=>({...r,paged:true}))
      if(!await privateHistory.setItem('sessions',JSON.stringify(index),pages,null,project?ids:row.id))return
      historyRows=historyRows.filter(r=>!targets.includes(r))
      for(const input of stored)projectInputs.forget(input.id)
      outbox.badge()
      refreshReferences()
      for(const key of ['pins','order'])state[key]=state[key].filter(id=>!ids.includes(id))
      if(!rows.some(r=>r.workspace===row.workspace)&&!projectInputs.entries().some(x=>x.workspace===row.workspace)){
        for(const key of ['projects','collapsed','projectOrder'])state[key]=state[key].filter(path=>path!==row.workspace)
      }
      if(active)reset()
      else if(ids.includes(session.parentId))$('backToParent')?.remove()
      commit()
      toast(project?'项目会话已删除，磁盘文件已保留':'会话已删除')
    }finally{switchingChat=false}
  }
  function options(anchor,row,group=false){
    const pinned=state.pins.includes(row.id),project=state.projects.includes(row.workspace)
    menu.replaceChildren()
    function action(id,label,glyph,fn){
      const button=btn(menu,id,label,()=>{menu.hidePopover();fn()},glyph)
      button.append(label)
    }
    action('newHere',group?'新建会话':'在此项目新建会话','SquarePen',()=>newChatIn(row.workspace))
    action('copyAbsolute','复制绝对路径','Copy',()=>copyAbsolute(row.workspace,group?null:row))
    if(group){
      action('copyRelative','复制相对路径','Copy',()=>copyLocation(row.workspace))
      action('pinProject',project?'取消置顶项目':'置顶项目',project?'PinOff':'Pin',()=>toggle('projects',row.workspace,true))
      action('removeChat','删除项目…','Trash2',()=>remove(row,true))
    }else{
    action('copyChat','复制会话链接','Link2',()=>copyChatLink(row))
    action('copyRelative','复制相对路径','Copy',()=>copyLocation(row.workspace,row))
    action('renameChat','重命名会话…','Pencil',()=>renameChat(row))
    action('pinChat',pinned?'取消置顶会话':'置顶会话',pinned?'PinOff':'Pin',()=>toggle('pins',row.id,true))
    action('pinProject',project?'取消置顶项目':'置顶所在项目',project?'FolderMinus':'FolderUp',()=>toggle('projects',row.workspace,true))
    action('removeChat','删除会话…','Trash2',()=>remove(row))
    }
    menu.showPopover()
    const r=anchor.getBoundingClientRect()
    menu.style.left=Math.max(6,r.right-menu.offsetWidth)+'px'
    menu.style.top=Math.max(6,Math.min(r.bottom+3,innerHeight-menu.offsetHeight-8))+'px'
    menu.firstChild.focus({preventScroll:true})
  }
  $('navScroll').addEventListener('scroll',()=>{if(menu.matches(':popover-open'))menu.hidePopover()})
  let dragged,mark
  function clearDrag(){
    mark?.classList.remove('insertBefore','insertAfter')
    mark=null
  }
  function render(){
    const scroll=$('navScroll').scrollTop
    const {sorted,groups,pinned}=sidebarModel(historyRows,state,projectInputs.entries().map(r=>r.workspace))
    const preview=session?.inputTitle&&composingFirstMessage(session)?session.inputTitle:''
    const fragment=document.createDocumentFragment()
    $('recentMode').setAttribute('aria-pressed',String(!state.grouped))
    $('projectMode').setAttribute('aria-pressed',String(!!state.grouped))
    $('resetOrder').hidden=!state.order.length&&!state.projectOrder.length
    function chats(parent,rows,section,showInput=false){
      const group=el(parent,'div','chatGroup')
      group.dataset.section=section
      if(preview&&showInput){
        const line=el(group,'div','chatRow')
        const input=el(line,'button','openChat inputPreview',preview)
        input.title=preview
        input.setAttribute('aria-current','true')
        input.onclick=focusComposer
      }
      function move(from,to,after,keyboard=false){
        const next=sidebarMove(sorted,rows,from,to,after)
        if(!next)return
        state.order=next
        const index=[...list.querySelectorAll('.chatGroup')].indexOf(group)
        commit()
        if(keyboard)list.querySelectorAll('.chatGroup')[index]?.querySelector('[data-id="'+from+'"]')?.focus()
      }
      for(const [i,row] of rows.entries()){
        const line=el(group,'div','chatRow')
        const open=btn(line,'openChat',row.title,()=>switchChat(row))
        open.textContent=row.title.replace(/\*\*(.+?)\*\*/g,'$1')
        open.title=row.title+'\n'+row.workspace+'\n拖动排序 · Alt + ↑ / ↓'
        const at=row.updatedAt||row.items?.findLast(m=>m.at)?.at||row.stats?.at
        if(at)open.title+='\n最近活动 · '+new Date(at).toLocaleString('zh-CN',{hour12:false})
        open.dataset.id=row.id
        outbox.mark(line,row)
        if(session?.id===row.id)open.setAttribute('aria-current','true')
        const more=btn(line,'chatMore','更多操作 · '+row.title,()=>options(more,row),'Ellipsis')
        more.setAttribute('aria-haspopup','true')
        line.oncontextmenu=e=>{e.preventDefault();options(more,row)}
        open.onkeydown=e=>{
          if(!e.altKey||!['ArrowUp','ArrowDown'].includes(e.key))return
          e.preventDefault()
          const down=e.key==='ArrowDown',target=rows[i+(down?1:-1)]
          if(target)move(row.id,target.id,down,true)
        }
        open.draggable=rows.length>1
        open.ondragstart=e=>{
          dragged={id:row.id,group}
          e.dataTransfer.effectAllowed='move'
          e.dataTransfer.setData('application/x-sg-chat',row.id)
          line.classList.add('moving')
        }
        const valid=()=>dragged?.group===group&&dragged.id!==row.id
        const below=e=>e.clientY>line.getBoundingClientRect().top+line.offsetHeight/2
        line.ondragover=e=>{
          clearDrag()
          if(!valid())return
          e.preventDefault()
          e.dataTransfer.dropEffect='move'
          mark=line
          line.classList.add(below(e)?'insertAfter':'insertBefore')
        }
        line.ondragleave=e=>{if(mark===line&&!line.contains(e.relatedTarget))clearDrag()}
        line.ondrop=e=>{
          if(!valid())return
          e.preventDefault()
          e.stopPropagation()
          const from=dragged.id
          clearDrag()
          dragged=null
          move(from,row.id,below(e))
        }
        open.ondragend=()=>{clearDrag();dragged=null;line.classList.remove('moving')}
      }
    }
    function caption(text){
      el(fragment,'div','chatCap',text)
    }
    function folder(path,fixed){
      const rows=groups.get(path),closed=state.collapsed.includes(path)
      const block=el(fragment,'div','projectBlock')
      const head=el(block,'div','projectHead')
      const label=workspaceLabel(path)
      const resume=!rows.length&&!(preview&&path===session?.workspace)
      const fold=btn(head,'projectFold',resume?'继续输入 · '+path:path,()=>resume?newChatIn(path):toggle('collapsed',path),resume?'SquarePen':closed?'ChevronRight':'ChevronDown')
      if(!resume)fold.setAttribute('aria-expanded',String(!closed))
      fold.append(icon(closed?'Folder':'FolderOpen'))
      el(fold,'span','folderName',label)
      const paths=fixed?fixedProjects:allProjects
      const moveProject=(from,to,after,keyboard=false)=>{
        const next=sidebarMove(paths,paths,from,to,after)
        if(!next)return
        if(fixed)state.projects=next
        else state.projectOrder=next
        commit()
        if(keyboard)list.querySelectorAll('.projectBlock[data-section="'+block.dataset.section+'"] .projectFold')[next.indexOf(from)]?.focus()
      }
      block.dataset.section=fixed?'pinned':'all'
      fold.draggable=paths.length>1
      fold.title=(resume?'继续输入 · ':'')+path+'\n拖动调整项目顺序 · Alt + ↑ / ↓'
      fold.onkeydown=e=>{
        if(!e.altKey||!['ArrowUp','ArrowDown'].includes(e.key))return
        e.preventDefault()
        const down=e.key==='ArrowDown',other=paths[paths.findIndex(r=>r.id===path)+(down?1:-1)]
        if(other)moveProject(path,other.id,down,true)
      }
      fold.ondragstart=e=>{
        dragged={id:path,paths}
        e.dataTransfer.effectAllowed='move'
        e.dataTransfer.setData('application/x-sg-project','project')
        block.classList.add('moving')
      }
      const valid=()=>dragged?.paths===paths&&dragged.id!==path
      const after=e=>e.clientY>=head.getBoundingClientRect().top+head.offsetHeight/2
      block.ondragover=e=>{
        if(dragged?.paths!==paths)return
        clearDrag()
        if(!valid())return
        e.preventDefault()
        e.dataTransfer.dropEffect='move'
        mark=block
        block.classList.add(after(e)?'insertAfter':'insertBefore')
      }
      block.ondragleave=e=>{if(mark===block&&!block.contains(e.relatedTarget))clearDrag()}
      block.ondrop=e=>{
        if(!valid())return
        e.preventDefault()
        e.stopPropagation()
        const from=dragged.id
        clearDrag()
        dragged=null
        moveProject(from,path,after(e))
      }
      fold.ondragend=()=>{clearDrag();dragged=null;block.classList.remove('moving')}
      const on=state.projects.includes(path)
      btn(head,'projectPin'+(on?' pinned':''),on?'取消置顶项目':'置顶项目',()=>toggle('projects',path,true),on?'PinOff':'Pin')
      const owner=rows[0]||{workspace:path}
      const more=btn(head,'projectMore','项目操作 · '+label,()=>options(more,owner,true),'Ellipsis')
      head.oncontextmenu=e=>{e.preventDefault();options(more,owner,true)}
      if(!closed)chats(block,rows,fixed?'fixedProject':'project',path===session?.workspace&&(!on||fixed))
    }
    if(pinned.length){caption('置顶会话');chats(fragment,pinned,'pinned')}
    const projects=state.projects.filter(path=>groups.has(path))
    const allProjects=[...groups.keys()].map(id=>({id}))
    const fixedProjects=projects.map(id=>({id}))
    if(projects.length){caption('置顶项目');for(const path of projects)folder(path,true)}
    if(!sorted.length&&!preview&&!(state.grouped&&groups.size))el(fragment,'div','empty','新任务会保存在这里')
    else if(state.grouped){
      caption('全部项目')
      for(const path of groups.keys())folder(path,false)
    }else{
      caption(state.order.length?'自定义顺序':'最近会话')
      chats(fragment,sorted,'recent',true)
    }
    list.replaceChildren(fragment)
    $('navScroll').scrollTop=scroll
    list.setAttribute('aria-busy','false')
  }
  return render
}
