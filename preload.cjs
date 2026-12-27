const {contextBridge,ipcRenderer}=require('electron')
let generation
contextBridge.exposeInMainWorld('desk',{
  call:async(op,data={})=>{
    const result=await ipcRenderer.invoke('desk',op,data,generation)
    if(op==='session'||op==='resetPassword')generation??=result.generation
    if(op==='resetPassword'||op==='updateProfile')generation=result.generation
    return result
  },
  listen:fn=>ipcRenderer.on('update',(_,ev)=>fn(ev))
})

// Keep the window API in the isolated world, including on the login screen.
if(process.platform==='win32')window.addEventListener('DOMContentLoaded',()=>{
  const caption=document.getElementById('windowCaption')
  if(!caption)return
  const toggle=caption.querySelector('[data-caption="maximize"]')
  ipcRenderer.on('caption-state',(_,maximized)=>{
    caption.classList.toggle('maximized',maximized)
    toggle.title=maximized?'向下还原':'最大化'
    toggle.setAttribute('aria-label',toggle.title)
  })
  for(const button of caption.querySelectorAll('button'))button.addEventListener('click',event=>{
    if(event.isTrusted&&!document.querySelector('dialog:modal'))ipcRenderer.send('caption-action',button.dataset.caption)
  })
  caption.hidden=false
},{once:true})

// Explorer's CF_HDROP and bitmap-only screenshots are not always exposed
// through Chromium's DataTransfer. Only consume a real user paste gesture.
window.addEventListener('keydown',e=>{
  if(!e.isTrusted||e.isComposing||!['input','refInput'].includes(e.target?.id)||e.altKey||
     !(e.ctrlKey&&e.key.toLowerCase()==='v'||e.shiftKey&&e.key==='Insert'))return
  const result=ipcRenderer.sendSync('captureAttachment')
  if(!result)return
  e.preventDefault()
  window.dispatchEvent(new CustomEvent('sg-attachment',{detail:JSON.stringify(result)}))
},true)
