'use strict'
// Only the immutable ID crosses the clipboard or gets saved into a draft.
// Resolve titles against the current account, never against another chat's content.
const chatPrefix='sg-harness-'
const chatToken=/sg-harness-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i
async function copyChatLink(row){
  try{
    await call('copyMessage',{text:chatPrefix+row.id})
    toast('已复制会话链接 · 粘贴到聊天框可见标题')
  }catch(e){failed(e)}
}
function referencedRow(link){
  const id=link.dataset.ref.slice(chatPrefix.length).toLowerCase()
  return historyRows.find(r=>r.id===id)
}
function labelReference(link){
  const row=referencedRow(link)
  const title=row?.title||'会话不可用'
  link.dataset.label=title
  link.title=title+'\n'+link.dataset.ref+'\n仅引用 ID，不附带聊天内容'
  link.setAttribute('aria-label',title)
  link.setAttribute('aria-disabled',String(!row))
}
function refreshReferences(){
  document.querySelectorAll('.chatRef').forEach(labelReference)
}
function linkParts(text){
  const fragment=document.createDocumentFragment()
  let start=0
  for(const m of text.matchAll(new RegExp(chatToken,'gi'))){
    const link=document.createElement('span')
    link.className='chatRef'
    link.contentEditable='false'
    link.tabIndex=0
    link.setAttribute('role','link')
    link.dataset.ref=m[0]
    const raw=document.createElement('span')
    raw.className='refId'
    raw.textContent=m[0]
    link.append(lucide.createElement(lucide.icons.MessageCircle),raw)
    labelReference(link)
    link.onclick=e=>{
      e.preventDefault()
      const row=referencedRow(link)
      if(!row)return toast('此会话已删除或不在当前账户中')
      if(row===session)return toast('已在当前会话')
      switchChat(row)
    }
    link.onkeydown=e=>{
      if(e.key==='Enter'||e.key===' '){e.stopPropagation();link.click()}
    }
    fragment.append(text.slice(start,m.index),link)
    start=m.index+m[0].length
  }
  fragment.append(text.slice(start))
  return fragment
}
function decorateReferences(fragment){
  const walker=document.createTreeWalker(fragment,NodeFilter.SHOW_TEXT)
  const nodes=[]
  while(walker.nextNode()){
    const node=walker.currentNode
    if(chatToken.test(node.data)&&!node.parentElement?.closest('code,pre,a,.katex,math,.chatRef'))nodes.push(node)
  }
  for(const node of nodes)node.replaceWith(linkParts(node.data))
}
function focusComposer(){
  ($('input').hidden?$('refInput'):$('input')).focus()
}
function setupReferences(){
  const source=$('input'),view=$('refInput')
  // Chips have raw ID text and a purely visual title. Range offsets therefore
  // stay in the same UTF-16 coordinate system as the Markdown source.
  function capture(){
    const selection=getSelection()
    if(!selection.rangeCount||!view.contains(selection.anchorNode)||!view.contains(selection.focusNode))return
    const range=selection.getRangeAt(0),before=range.cloneRange()
    before.selectNodeContents(view)
    before.setEnd(range.startContainer,range.startOffset)
    const start=before.toString().length
    source.setSelectionRange(start,start+range.toString().length)
  }
  function location(offset){
    let index=0
    for(const child of view.childNodes){
      if(offset<=child.textContent.length){
        if(child.nodeType===3)return [child,offset]
        return [view,index+(offset?1:0)]
      }
      offset-=child.textContent.length
      index++
    }
    return [view,index]
  }
  function select(start,end){
    source.setSelectionRange(start,end)
    if(!view.hidden)getSelection().setBaseAndExtent(...location(start),...location(end))
  }
  function sync(){
    const active=document.activeElement===source||view.contains(document.activeElement)
    const rich=chatToken.test(source.value)
    if(!rich&&view.hidden)return
    const start=source.selectionStart,end=source.selectionEnd
    if(rich&&!view.hidden&&source.value===view.textContent&&
       !Array.from(view.childNodes).some(n=>n.nodeType===3&&chatToken.test(n.data)))return
    source.hidden=rich
    view.hidden=!rich
    view.replaceChildren(rich?linkParts(source.value):'')
    if(active){focusComposer();select(start,end)}
  }
  const onChange=()=>{
    source.value=view.textContent
    capture()
    source.dispatchEvent(new Event('input',{bubbles:true}))
  }
  view.addEventListener('paste',e=>{
    if(e.defaultPrevented||!e.clipboardData)return
    const text=e.clipboardData.getData('text/plain')
    if(!text)return
    e.preventDefault()
    document.execCommand('insertText',false,text)
  })
  view.oninput=e=>{if(!e.isComposing)onChange()}
  view.oncompositionend=onChange
  view.onkeydown=e=>{
    if(e.target!==view||e.isComposing||e.keyCode===229)return
    capture()
    if(e.key==='Backspace'||e.key==='Delete'){
      let start=source.selectionStart,end=source.selectionEnd
      const collapsed=start===end
      let remove=false
      for(const match of source.value.matchAll(new RegExp(chatToken,'gi'))){
        const a=match.index,b=a+match[0].length
        if(collapsed?(e.key==='Backspace'?start===b:start===a):(start<b&&end>a)){
          start=Math.min(start,a)
          end=Math.max(end,b)
          remove=true
          if(collapsed)break
        }
      }
      if(remove){
        e.preventDefault()
        composerHistory.transaction(()=>{
          source.setRangeText('',start,end,'start')
          source.dispatchEvent(new Event('input',{bubbles:true}))
          focusComposer()
          select(start,start)
        })
        return
      }
    }
    source.onkeydown(e)
    if(e.key==='Enter'&&!e.defaultPrevented&&!e.isComposing&&e.keyCode!==229){
      e.preventDefault()
      document.execCommand('insertText',false,'\n')
    }
  }
  view.oncopy=view.oncut=e=>{
    if(getSelection().isCollapsed)return
    e.preventDefault()
    // Selection.toString() serializes painted layout (including flex boxes).
    // Range offsets instead map directly to the original ID-bearing draft.
    capture()
    e.clipboardData.setData('text/plain',source.value.slice(source.selectionStart,source.selectionEnd))
    if(e.type==='cut')document.execCommand('delete')
  }
  source.addEventListener('paste',e=>{
    const text=e.clipboardData?.getData('text/plain')
    if(e.defaultPrevented||!text||!chatToken.test(text))return
    e.preventDefault()
    composerHistory.prepare()
    source.setRangeText(text,source.selectionStart,source.selectionEnd,'end')
    source.dispatchEvent(new Event('input',{bubbles:true}))
  })
  new MutationObserver(()=>view.inert=source.disabled).observe(source,{attributes:true,attributeFilter:['disabled']})
  return {sync,capture,select}
}
