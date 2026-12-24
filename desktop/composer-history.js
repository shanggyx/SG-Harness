'use strict'
// The textarea and the rich reference editor share a logical UTF-16 selection.
// Keep only draft text and attachment references in memory, never file contents.
function setupComposerHistory(){
  const source=$('input'),rich=$('refInput')
  let past=[],future=[],last,group,op='',composing=false,restoring=false,isolated=false
  function snapshot(){
    return {text:source.value,assets:queuedAssets.slice(),start:source.selectionStart,end:source.selectionEnd}
  }
  function same(a,b){
    return a&&a.text===b.text&&a.assets.length===b.assets.length&&a.assets.every((v,i)=>b.assets[i].id===v.id)
  }
  function reset(){
    past=[];future=[];group=null;op='';composing=false;isolated=false
    last=snapshot()
  }
  function prepare(kind=''){
    if(restoring||composing)return
    referenceEditor.capture()
    last=snapshot()
    op=kind
  }
  function record(){
    if(restoring||composing)return
    const state=snapshot(),type=isolated?'':op
    op=''
    if(!last||same(last,state)){last=state;return}
    const now=performance.now()
    // Coalesce contiguous typing and auto-repeat, not a paste, IME commit,
    // selection replacement, attachment change or toolbar operation.
    const merge=['insertText','deleteContentBackward','deleteContentForward'].includes(type)
      &&last.start===last.end&&state.start===state.end&&last.assets.length===state.assets.length
      &&Math.abs(state.text.length-last.text.length)<=2
    if(!merge||group?.type!==type||group.caret!==last.start||now-group.at>750){
      past.push(last)
      if(past.length>100)past.shift()
    }
    group=merge?{type,caret:state.end,at:now}:null
    last=state
    future=[]
  }
  function step(redo){
    if(switchingChat||loadingDraft||window.uploading||!ready||source.disabled||composing)return
    const next=(redo?future:past).pop()
    if(!next)return
    referenceEditor.capture()
    const destination=redo?past:future
    destination.push(snapshot())
    restoring=true
    try{
      source.value=next.text
      window.queuedAssets=next.assets.slice()
      drawQueue()
      focusComposer()
      referenceEditor.select(next.start,next.end)
      commands.refresh()
      last=snapshot();group=null;op=''
    }finally{restoring=false}
  }
  // Chromium can emit only input for programmatic insertText. Recover
  // the replaced selection from the committed range, even for equal lengths.
  source.addEventListener('input',e=>{
    if(restoring||composing||isolated||op||e.inputType!=='insertText'||!e.data)return
    const start=source.selectionEnd-e.data.length
    const end=source.selectionEnd+last.text.length-source.value.length
    if(start>=0&&end>=start&&last.text.slice(0,start)+e.data+last.text.slice(end)===source.value){
      last.start=start
      last.end=end
    }
  },true)
  for(const field of [source,rich]){
    field.addEventListener('compositionstart',()=>{prepare();composing=true})
    field.addEventListener('compositionend',()=>{composing=false;record()})
    field.addEventListener('beforeinput',e=>{
      if(e.inputType==='historyUndo'||e.inputType==='historyRedo'){
        if(e.cancelable){e.preventDefault();step(e.inputType==='historyRedo')}
        return
      }
      if(!e.isComposing)prepare(e.inputType)
    })
  }
  document.querySelector('.composer').addEventListener('keydown',e=>{
    if(e.defaultPrevented||e.isComposing||composing||e.keyCode===229||e.altKey||!(e.ctrlKey||e.metaKey))return
    if(!e.target.closest('#input,#refInput,#attached,#mdTools'))return
    const key=e.key.toLowerCase()
    if(key!=='z'&&key!=='y')return
    e.preventDefault()
    e.stopPropagation()
    step(key==='y'||e.shiftKey)
  },true)
  function transaction(change){
    prepare()
    isolated=true
    try{change()}finally{isolated=false;group=null;op=''}
  }
  reset()
  return {record,reset,prepare,transaction}
}
