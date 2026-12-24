'use strict'
// All views project the same row objects. Only IDs and workspace paths are saved
// as preferences. A group reorder changes just its slots in the shared order.
function sidebarModel(rows,state){
  const byId=new Map(rows.map(row=>[row.id,row]))
  const order=new Set(state.order||[])
  const sorted=rows.filter(r=>!order.has(r.id))
  for(const id of order)if(byId.has(id))sorted.push(byId.get(id))
  const groups=new Map(rows.map(row=>[row.workspace,[]]))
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
  for(const key of ['pins','projects','collapsed','order'])state[key]??=[]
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
    if(top)list.scrollTop=0
  }
  function toggle(key,id,top=false){
    state[key]=state[key].includes(id)?state[key].filter(x=>x!==id):[id,...state[key]]
    commit(top)
  }
  $('recentMode').onclick=()=>{state.grouped=false;commit(true)}
  $('projectMode').onclick=()=>{state.grouped=true;commit(true)}
  $('resetOrder').onclick=()=>{state.order=[];commit(true);toast('已恢复最近优先')}
  async function remove(row){
    if(!ready||liveRuns.has(row)||outbox.dispatching(row)||switchingChat||window.uploading)return toast('请等待当前操作完成')
    if(!historyRows.includes(row))return
    const active=session===row
    const draft=active&&($('input').value||queuedAssets.length)
    const message='将从会话、项目和置顶区永久删除这段聊天的所有版本、草稿和上下文，无法撤销。项目文件、独立分支、附件和用量记录会保留。'+
      (row.waiting?.length?'同时删除 '+row.waiting.length+' 条待发或定时消息。':'')+
      (draft?'当前未发送的草稿也会清空。':'')
    if(!await consent('删除这条会话？',message+'\n'+row.title+'\n'+row.workspace,'永久删除',true))return
    if(liveRuns.has(row)||outbox.dispatching(row)||switchingChat||!historyRows.includes(row)||active!==(session===row))return toast('会话状态已变化，请重试')
    switchingChat=true
    try{
      const rows=historyRows.filter(r=>r!==row)
      const pages=rows.filter(r=>!r.paged).map(displayPage)
      const index=rows.map(({items,...r})=>({...r,paged:true}))
      if(!await privateHistory.setItem('sessions',JSON.stringify(index),pages,null,row.id))return
      historyRows=rows
      outbox.badge()
      refreshReferences()
      for(const key of ['pins','order'])state[key]=state[key].filter(id=>id!==row.id)
      if(!rows.some(r=>r.workspace===row.workspace)){
        for(const key of ['projects','collapsed'])state[key]=state[key].filter(path=>path!==row.workspace)
      }
      if(active)reset()
      else if(session.parentId===row.id)$('backToParent')?.remove()
      commit()
      toast('会话已删除')
    }finally{switchingChat=false}
  }
  function options(anchor,row){
    const pinned=state.pins.includes(row.id),project=state.projects.includes(row.workspace)
    menu.replaceChildren()
    function action(id,label,glyph,fn){
      const button=btn(menu,id,label,()=>{menu.hidePopover();fn()},glyph)
      button.append(label)
    }
    action('copyChat','复制会话链接','Link2',()=>copyChatLink(row))
    action('renameChat','重命名会话…','Pencil',()=>renameChat(row))
    action('pinChat',pinned?'取消置顶会话':'置顶会话',pinned?'PinOff':'Pin',()=>toggle('pins',row.id,true))
    action('pinProject',project?'取消置顶项目':'置顶所在项目',project?'FolderMinus':'FolderUp',()=>toggle('projects',row.workspace,true))
    action('removeChat','删除会话…','Trash2',()=>remove(row))
    menu.showPopover()
    const r=anchor.getBoundingClientRect()
    menu.style.left=Math.max(6,r.right-menu.offsetWidth)+'px'
    menu.style.top=Math.max(6,Math.min(r.bottom+3,innerHeight-menu.offsetHeight-8))+'px'
    menu.firstChild.focus({preventScroll:true})
  }
  list.addEventListener('scroll',()=>{if(menu.matches(':popover-open'))menu.hidePopover()})
  let dragged,mark
  function clearDrag(){
    mark?.classList.remove('insertBefore','insertAfter')
    mark=null
  }
  function render(){
    const scroll=list.scrollTop
    const {sorted,groups,pinned}=sidebarModel(historyRows,state)
    const fragment=document.createDocumentFragment()
    $('recentMode').setAttribute('aria-pressed',String(!state.grouped))
    $('projectMode').setAttribute('aria-pressed',String(!!state.grouped))
    $('resetOrder').hidden=!state.order.length
    function chats(parent,rows,section){
      const group=el(parent,'div','chatGroup')
      group.dataset.section=section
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
        open.textContent=(row.draftOnly?'草稿 · ':'')+row.title.replace(/\*\*(.+?)\*\*/g,'$1')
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
      const label=path.split(/[\\/]/).filter(Boolean).pop()||path
      const fold=btn(head,'projectFold',path,()=>toggle('collapsed',path),closed?'ChevronRight':'ChevronDown')
      fold.setAttribute('aria-expanded',String(!closed))
      fold.append(icon(closed?'Folder':'FolderOpen'))
      el(fold,'span','folderName',label)
      el(fold,'small','chatCount',String(rows.length))
      const on=state.projects.includes(path)
      btn(head,'projectPin'+(on?' pinned':''),on?'取消置顶项目':'置顶项目',()=>toggle('projects',path,true),on?'PinOff':'Pin')
      if(!closed)chats(block,rows,fixed?'fixedProject':'project')
    }
    if(pinned.length){caption('置顶会话');chats(fragment,pinned,'pinned')}
    const projects=state.projects.filter(path=>groups.has(path))
    if(projects.length){caption('置顶项目');for(const path of projects)folder(path,true)}
    if(!sorted.length)el(fragment,'div','empty','新任务会保存在这里')
    else if(state.grouped){
      caption('全部项目')
      for(const path of groups.keys())folder(path,false)
    }else{
      caption(state.order.length?'自定义顺序':'最近会话')
      chats(fragment,sorted,'recent')
    }
    list.replaceChildren(fragment)
    list.scrollTop=scroll
    list.setAttribute('aria-busy','false')
  }
  return render
}
