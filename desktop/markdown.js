'use strict'
// Transform the selected source, never the preview DOM. Positions use the
// textarea's UTF-16 offsets, including for Chinese text and emoji.
function markdownEdit(value,start,end,kind){
  let selected=value.slice(start,end)
  const change=(text,offset=0,count=text.length)=>({start,end,text,offset,count})
  const tick=String.fromCharCode(96)
  const fence=s=>tick.repeat(1+(s.match(/\x60+/g)||[]).reduce((n,x)=>Math.max(n,x.length),0))
  const marks={bold:'**',italic:'*',strike:'~~',inline:fence(selected)}
  if(Object.hasOwn(marks,kind)){
    const mark=marks[kind],n=mark.length
    if(start>=n&&value.slice(start-n,start)===mark&&value.slice(end,end+n)===mark){
      start-=n;end+=n
      return change(selected)
    }
    const body=selected||({bold:'粗体',italic:'斜体',strike:'删除线',inline:'代码'})[kind]
    const pad=kind==='inline'&&(body.startsWith(tick)||body.endsWith(tick))?' ':''
    return change(mark+pad+body+pad+mark,n+pad.length,body.length)
  }
  if(kind==='math'||kind==='display'){
    const body=selected||'\\frac{a}{b}'
    const left=kind==='math'?'$':(start&&value[start-1]!=='\n'?'\n':'')+'$$\n'
    const right=kind==='math'?'$':'\n$$'+(end<value.length&&value[end]!=='\n'?'\n':'')
    return change(left+body+right,left.length,body.length)
  }
  if(kind==='link'){
    const label=selected||'链接文字'
    if(/^https?:\/\/\S+$/i.test(selected))return change('[链接文字]('+selected+')',1,4)
    return change('['+label+'](https://)',label.length+3,8)
  }
  if(kind==='block'||kind==='table'){
    const before=start&&value[start-1]!=='\n'?'\n':''
    const after=end<value.length&&value[end]!=='\n'?'\n':''
    if(kind==='block'){
      const marker=fence(selected).padEnd(3,tick)
      const body=selected||'代码'
      return change(before+marker+'\n'+body+(body.endsWith('\n')?'':'\n')+marker+after,before.length+marker.length+1,body.length)
    }
    const body=selected.replaceAll('|','\\|').replaceAll('\n',' ')||'内容'
    const head='| 项目 | 说明 |\n| --- | --- |\n| '
    return change(before+head+body+' | 备注 |'+after,before.length+head.length,body.length)
  }
  start=value.slice(0,start).lastIndexOf('\n')+1
  if(end>start&&value[end-1]==='\n')end--
  const stop=value.indexOf('\n',end)
  end=stop<0?value.length:stop
  const lines=value.slice(start,end).split('\n')
  const prefix=i=>({heading:'## ',quote:'> ',bullet:'- ',number:(i+1)+'. ',task:'- [ ] '})[kind]
  const undo=lines.every((line,i)=>line.startsWith(prefix(i)))
  const result=lines.map((line,i)=>undo?line.slice(prefix(i).length):prefix(i)+line).join('\n')
  return change(result,lines.length===1&&!undo?prefix(0).length:0,lines.length===1&&!undo?lines[0].length:result.length)
}
if(typeof module!=='undefined')module.exports={markdownEdit}

function setupMarkdownEditor(){
  const input=$('input'),bar=$('mdBar'),preview=$('mdPreview'),button=$('mdToggle')
  const original=input.placeholder
  let frame,previous
  const tools=[
    ['heading','Heading2','标题'],['bold','Bold','加粗','B'],['italic','Italic','斜体','I'],['strike','Strikethrough','删除线'],
    ['bullet','List','无序列表'],['number','ListOrdered','有序列表'],['task','ListChecks','任务清单'],['quote','Quote','引用'],
    ['inline','Code','行内代码','E'],['block','SquareCode','代码块'],['link','Link','链接','K'],['table','Table2','表格'],['math','Sigma','行内公式 $…$'],['display','SquareFunction','独立公式 $$…$$']
  ]
  function hint(){
    $('sendHint').textContent=!bar.hidden?'Enter 换行 · Ctrl + Enter 发送':
      (prefs.sendKey==='ctrl'?'Ctrl + Enter':'Enter')+' 发送 · Shift + Enter 换行'
    $('send').setAttribute('aria-keyshortcuts',!bar.hidden||prefs.sendKey==='ctrl'?'Control+Enter':'Enter')
  }
  function followInput(){
    if(preview.hidden)return
    const field=input.hidden?$("refInput"):input
    const range=field.scrollHeight-field.clientHeight
    if(range>0)preview.scrollTop=field.scrollTop/range*(preview.scrollHeight-preview.clientHeight)
  }
  for(const field of [input,$('refInput')])field.addEventListener('scroll',followInput)
  function refresh(){
    if(preview.hidden||previous===input.value)return
    previous=input.value
    cancelAnimationFrame(frame)
    preview.classList.toggle('plain',previous.trimStart().startsWith('/'))
    if(!previous.trim()){preview.replaceChildren();return}
    frame=requestAnimationFrame(()=>{
      if(preview.hidden)return
      if(preview.classList.contains('plain'))preview.textContent=previous
      else renderMarkdown(preview,previous)
      followInput()
    })
  }
  function layout(open,split){
    button.setAttribute('aria-expanded',String(open))
    bar.hidden=!open
    preview.hidden=!open||!split
    $('mdPreviewToggle').setAttribute('aria-pressed',String(split))
    input.placeholder=open?'输入 Markdown，按 Ctrl + Enter 发送…':original
    if(preview.hidden){previous=undefined;preview.replaceChildren()}
    hint()
    refresh()
    focusComposer()
  }
  function edit(kind){composerHistory.transaction(()=>format(kind))}
  function format(kind){
    focusComposer()
    referenceEditor.capture()
    const x=markdownEdit(input.value,input.selectionStart,input.selectionEnd,kind)
    referenceEditor.select(x.start,x.end)
    // Both editor surfaces report this as one formatting transaction.
    if(!document.execCommand(x.text?'insertText':'delete',false,x.text)){
      input.setRangeText(x.text,x.start,x.end)
      input.dispatchEvent(new Event('input',{bubbles:true}))
    }
    referenceEditor.select(x.start+x.offset,x.start+x.offset+x.count)
  }
  for(const [kind,glyph,label,key] of tools){
    const b=document.createElement('button')
    b.dataset.format=kind
    b.title=label+(key?' · Ctrl + '+key:'')
    b.setAttribute('aria-label',label)
    if(key)b.setAttribute('aria-keyshortcuts','Control+'+key)
    b.append(lucide.createElement(lucide.icons[glyph]))
    b.onmousedown=e=>e.preventDefault()
    b.onclick=()=>edit(kind)
    $('mdTools').append(b)
  }
  button.onclick=()=>layout(bar.hidden,$('mdPreviewToggle').getAttribute('aria-pressed')==='true')
  $('mdPreviewToggle').onclick=()=>layout(true,preview.hidden)
  function shortcut(e){
    if(!e.ctrlKey||e.altKey)return false
    const key=e.key.toUpperCase()
    if(e.shiftKey&&key==='M'){e.preventDefault();button.click();return true}
    const tool=!e.shiftKey&&tools.find(t=>t[3]===key)
    if(!tool)return false
    e.preventDefault()
    edit(tool[0])
    return true
  }
  return {refresh,hint,shortcut,get open(){return !bar.hidden}}
}
