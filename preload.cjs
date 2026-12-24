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
