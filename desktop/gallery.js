'use strict'
// The owner supplies a snapshot of the current group, the viewer owns no files.
// Never handle arrows in editable fields, over an open context menu or another dialog.
;(()=>{
  const bindings=new WeakMap()
  function clear(dialog){
    const old=bindings.get(dialog)
    if(old){old.stop();bindings.delete(dialog)}
  }
  function show(dialog,host,count,index,select){
    clear(dialog)
    if(count<2||index<0||index>=count)return
    const abort=new AbortController()
    const nav=document.createElement('div')
    nav.className='gallery-nav'
    nav.setAttribute('role','group')
    nav.setAttribute('aria-label','图片切换')
    host.classList.add('gallery-group')
    const move=step=>{
      const next=index+step
      if(next<0||next>=count||!dialog.open||!host.isConnected)return
      select(next,step)
    }
    for(const step of [-1,1]){
      const b=document.createElement('button')
      b.type='button';b.className='gallery-turn'
      b.dataset.galleryStep=step
      b.disabled=step<0?index===0:index===count-1
      b.title=step<0?'上一张（←）':'下一张（→）'
      b.setAttribute('aria-label',step<0?'上一张图片':'下一张图片')
      b.setAttribute('aria-keyshortcuts',step<0?'ArrowLeft':'ArrowRight')
      b.innerHTML='<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="'+(step<0?'M15 5l-7 7 7 7':'M9 5l7 7-7 7')+'"/></svg>'
      b.onclick=e=>{e.preventDefault();e.stopPropagation();move(step)}
      nav.append(b)
    }
    const position=document.createElement('span')
    position.className='gallery-counter';position.setAttribute('role','status')
    position.setAttribute('aria-live','polite')
    position.textContent=(index+1)+' / '+count
    nav.append(position);host.append(nav)
    const signal=abort.signal
    dialog.addEventListener('keydown',e=>{
      if(e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||e.isComposing||!dialog.open)return
      if(e.target.closest('input,textarea,select,[contenteditable=true]')||dialog.querySelector('[role=menu]:not([hidden]):not([popover]),:popover-open'))return
      if(e.key!=='ArrowLeft'&&e.key!=='ArrowRight')return
      e.preventDefault();e.stopPropagation();move(e.key==='ArrowLeft'?-1:1)
    },{capture:true,signal})
    const stop=()=>{abort.abort();nav.remove();host.classList.remove('gallery-group')}
    bindings.set(dialog,{stop})
    dialog.addEventListener('close',()=>{if(!dialog.open)clear(dialog)},{signal})
  }
  function focus(dialog,step){
    const b=dialog.querySelector('[data-gallery-step="'+step+'"]:enabled')||dialog.querySelector('[data-gallery-step]:enabled')
    b?.focus({preventScroll:true})
  }
  window.PreviewArrows=Object.freeze({show,clear,focus})
})()
