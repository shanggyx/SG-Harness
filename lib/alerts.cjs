'use strict'
// Notification bodies never contain prompts, file names or generated text.
const notices={
  reply:['回复已完成','有一条新回复，点击返回会话。'],
  question:['等待你回答','打开会话回答问题，继续当前任务。'],
  review:['需要你确认','有一项操作正在等待审批。'],
  paused:['任务已暂停','打开会话查看执行结果和待发消息。'],
  due:['定时消息已到期','点击打开原会话，确认并继续发送。']
}
function alerts({Notification,nativeImage},getWindow,smoke){
  const active=new Map()
  function close(id){
    const n=active.get(id)
    if(n){active.delete(id);n.close()}
  }
  function clear(){
    for(const id of [...active.keys()])close(id)
    const win=getWindow()
    if(win&&!win.isDestroyed()&&!smoke&&process.platform==='win32')win.setOverlayIcon(null,'')
  }
  function handle({id,kind,covered,icon}){
    const win=getWindow()
    if(!win||win.isDestroyed())return false
    if(kind==='badge'){
      if(!smoke&&process.platform==='win32'){
        if(icon&&(!/^data:image\/png;base64,[\w+/=]+$/.test(icon)||icon.length>16000))return false
        win.setOverlayIcon(icon?nativeImage.createFromDataURL(icon):null,icon?'有未读回复':'')
      }
      return true
    }
    if(!/^[a-f0-9-]{36}$/.test(id))return false
    if(kind==='read'){close(id);return true}
    if(!Object.hasOwn(notices,kind)||(!covered&&win.isFocused()&&win.isVisible()&&!win.isMinimized()))return false
    if(smoke){win.webContents.send('update',{event:'smoke.notice',data:{id,kind}});return true}
    if(!Notification.isSupported())return false
    close(id)
    const [title,body]=notices[kind]
    const note=new Notification({title:'SG Harness · '+title,body,silent:true})
    active.set(id,note)
    note.on('click',()=>{
      if(active.get(id)!==note||win.isDestroyed())return
      active.delete(id)
      if(win.isMinimized())win.restore()
      win.show()
      win.focus()
      win.webContents.send('update',{event:'notice.open',data:{id}})
    })
    const forget=()=>{if(active.get(id)===note)active.delete(id)}
    note.on('close',forget)
    note.on('failed',()=>{forget();if(!win.isDestroyed())win.flashFrame(true)})
    note.show()
    return true
  }
  return {handle,clear}
}
module.exports={alerts}
