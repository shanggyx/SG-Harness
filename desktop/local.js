'use strict'
window.queuedAssets=[]
const mediaURL=a=>'harness-media://local/'+profile.generation+'/'+a.id
function bytesLabel(size){
  if(size<1024)return size+' B'
  const i=Math.floor(Math.log2(size)/10)
  return (size/1024**i).toFixed(2)+' '+['B','KB','MB','GB'][i]
}
function localButton(title,onClick){
  const b=document.createElement('button')
  b.type='button';b.textContent=title;b.onclick=onClick
  return b
}
// Only remove the draft reference. The encrypted library and past messages keep their copy.
function detachDraftAsset(asset){
  if(window.uploading||switchingChat||!queuedAssets.includes(asset))return
  composerHistory.prepare()
  window.queuedAssets=queuedAssets.filter(item=>item!==asset)
  drawQueue()
  focusComposer()
}
function removePictureKey(e,picture){
  if(e.defaultPrevented||e.isComposing||e.keyCode===229||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return
  if(e.key!=='Backspace'&&!(picture&&e.key==='Delete'))return
  if(!picture){
    if($('input').value||$('input').disabled)return
    picture=queuedAssets.findLast(a=>a.mime.startsWith('image/'))
  }
  if(!picture)return
  e.preventDefault()
  // Holding Backspace to clear a sentence must not erase the images after it.
  if(!e.repeat)detachDraftAsset(picture)
}
function renderAssets(container,items,mode='history'){
  const list=document.createElement('div')
  list.className='assetList'
  for(const a of items){
    const row=document.createElement('div')
    row.className='assetRow'
    const thumbnail=mode==='queue'&&a.mime.startsWith('image/')
    const view=localButton('',()=>previewAsset(a))
    view.title=a.name
    if(a.mime.startsWith('image/')){
      const img=document.createElement('img')
      img.src=mediaURL(a);img.alt='';img.loading='lazy'
      view.append(img)
      bindPicture(view,a,mode==='queue')
    }else{
      const ext=document.createElement('b')
      ext.textContent=(a.name.includes('.')?a.name.split('.').pop():'FILE').toUpperCase().slice(0,5)
      view.append(ext)
    }
    const text=document.createElement('span'),label=document.createElement('small')
    text.textContent=a.name
    label.textContent=bytesLabel(a.size)+(a.shared?' · 已复制到项目':a.submitted?' · 随消息提交':mode==='history'?' · 本机留档':'')
    text.append(label)
    if(thumbnail){
      row.classList.add('queuedImage')
      const frame=document.createElement('div')
      frame.className='thumbFrame'
      view.setAttribute('aria-label','查看图片 '+a.name)
      view.setAttribute('aria-keyshortcuts','Backspace Delete')
      view.addEventListener('keydown',e=>removePictureKey(e,a))
      frame.append(view)
      text.title=a.name
      row.append(frame,text)
    }else{
      view.append(text)
      row.append(view)
    }
    if(!a.broken){
      const copy=image=>{
        const button=localButton(image?'复制图片':'复制文件',async()=>{
          button.disabled=true
          try{
            await copyAsset(a,image)
          }catch(e){failed(e)}finally{button.disabled=false}
        })
        button.className='assetCopy'
        if(thumbnail){
          button.setAttribute('aria-label',button.textContent)
          button.replaceChildren(lucide.createElement(image?lucide.icons.Images:lucide.icons.Files))
        }
        button.title=image?'复制图片内容':'复制文件 · 临时副本将在 10 分钟后清理'
        row.append(button)
      }
      if(a.mime.startsWith('image/'))copy(true)
      copy(false)
    }
    if(mode==='queue'){
      if(a.mime.startsWith('video/')){
        const sound=localButton(a.mute?'仅画面':'含声音',()=>{
          if(window.uploading||switchingChat)return
          composerHistory.prepare()
          window.queuedAssets=queuedAssets.map(x=>x===a?{...x,mute:!x.mute}:x)
          drawQueue()
        })
        sound.className='trackToggle'
        sound.setAttribute('aria-pressed',String(!a.mute))
        sound.title=a.mute?'点击同时发送视频声音':'点击只发送画面，可使用普通视觉模型'
        row.append(sound)
      }
      const remove=localButton('×',()=>detachDraftAsset(a))
      remove.setAttribute('aria-label','从消息移除 '+a.name)
      remove.title='从消息移除，仍在附件库中'
      if(thumbnail){
        remove.className='thumbRemove'
        remove.replaceChildren(lucide.createElement(lucide.icons.X))
        row.querySelector('.thumbFrame').append(remove)
      }else row.append(remove)
    }
    if(mode==='library'){
      if(!a.broken)row.append(localButton('附到对话',()=>{queueAsset(a);$('config').close();focusComposer()}))
      row.append(localButton('删除',async()=>{
        if(!await consent('删除本机附件？','历史消息将无法再打开此附件。已导出的副本不会被删除。\n'+a.name,'删除'))return
        try{await call('assetRemove',{id:a.id});window.queuedAssets=queuedAssets.filter(x=>x.id!==a.id);drawQueue();composerHistory.reset();await refreshStorage()}
        catch(e){failed(e)}
      }))
    }
    list.append(row)
  }
  container.append(list)
}
function previewAsset(a,album){
  $('assetTitle').textContent=a.name
  $('assetSize').textContent=a.size==null?'项目图片':bytesLabel(a.size)
  const kind=a.mime.split('/')[0]
  const pane=$('assetContent'),dialog=$('assetView')
  PreviewArrows.clear(dialog)
  dialog.classList.toggle('imageLightbox',kind==='image')
  dialog.classList.remove('original')
  if(kind==='image')$('assetSize').textContent+='  ·  双击缩放  ·  右键更多  ·  Esc 关闭'
  pane.replaceChildren()
  if(['image','audio','video'].includes(kind)){
    const el=document.createElement(kind==='image'?'img':kind)
    if(kind==='image')el.alt=a.name
    el.controls=true
    el.onerror=()=>{if(el.isConnected)pane.textContent='附件不可用或格式不支持，可尝试另存为。'}
    if(kind==='image')bindPicture(el,a,false,true)
    el.src=mediaURL(a)
    pane.append(el)
  }else pane.textContent='此格式仅支持另存为。不会自动解压或执行。'
  $('assetSave').onclick=async()=>{
    try{if(await call('assetExport',{id:a.id})){ $('assetView').close();toast('附件已导出') }}
    catch(e){failed(e)}
  }
  if(!dialog.open)dialog.showModal()
  if(kind==='image'&&album){
    PreviewArrows.show(dialog,dialog,album.images.length,album.pos,(pos,step)=>{
      if(!album.active())return dialog.close()
      previewAsset(album.images[pos],{...album,pos})
      PreviewArrows.focus(dialog,step)
    })
  }
}
function drawQueue(){
  $('attached').replaceChildren()
  $('attachTray').hidden=!queuedAssets.length
  renderAssets($('attached'),queuedAssets,'queue')
  const sound=queuedAssets.some(a=>a.mime.startsWith('audio/')||a.mime.startsWith('video/')&&!a.mute)
  $('shareNote').textContent=queuedAssets.length+'/9 · 文件、图片、音频每个 ≤ 100 MB · 视频每个 ≤ 1 GB'+
    (sound?' · 有声附件需音频模型，超过 3 分钟取首、中、尾各 1 分钟':' · 文档按长度摘录，视频发送抽帧')
  update()
  draftChanged()
}
function resetAssets(){
  window.queuedAssets=[]
  drawQueue()
}
function queueAsset(...batch){
  composerHistory.prepare()
  for(const a of batch){
    if(queuedAssets.length>=9){toast('每条消息最多 9 个附件');break}
    if(!queuedAssets.some(x=>x.id===a.id))queuedAssets.push({...a})
  }
  drawQueue()
}
async function readPDF(a){
  const pdf=await import('./vendor/pdf.min.mjs')
  pdf.GlobalWorkerOptions.workerSrc=new URL('./vendor/pdf.worker.min.mjs',location.href).href
  const bytes=await call('assetPdf',{id:a.id})
  const task=pdf.getDocument({data:new Uint8Array(bytes),isEvalSupported:false,useWorkerFetch:false,disableFontFace:true,stopAtErrors:true})
  let text=''
  const timer=setTimeout(()=>task.destroy(),20000)
  try{
    const doc=await task.promise
    const pages=Math.min(100,doc.numPages)
    for(let i=1;i<=pages;i++){
      const page=await doc.getPage(i)
      const lines=await page.getTextContent()
      const body=lines.items.map(x=>(x.str||'')+(x.hasEOL?'\n':' ')).join('').trim()
      if(body)text+='\n[p.'+i+'] '+body
      page.cleanup()
      if(text.length>39950)break
    }
    if(!text)throw Error('未发现可提取文字，扫描件请以图片发送')
    return doc.numPages>pages||text.length>39950?text.slice(0,39950)+'\n（PDF 仅截取前段）':text
  }finally{clearTimeout(timer);await task.destroy()}
}
// Use the encrypted media range handler. Only a bounded JPEG crosses the model bridge.
async function visualSample(a){
  const video=a.mime.startsWith('video/')
  const el=document.createElement(video?'video':'img')
  el.crossOrigin='anonymous'
  if(video){el.muted=true;el.preload='auto'}
  function once(event,action){
    return new Promise((resolve,reject)=>{
      const done=ok=>{
        clearTimeout(timer);el['on'+event]=el.onerror=null
        if(ok)resolve()
        else reject(Error(a.name+' 无法解码，视频请使用可播放的 MP4 或 WebM'))
      }
      const timer=setTimeout(()=>done(false),20000)
      el['on'+event]=()=>done(true)
      el.onerror=()=>done(false)
      try{action()}catch{done(false)}
    })
  }
  try{
    await once(video?'loadeddata':'load',()=>{el.src=mediaURL(a)})
    const canvas=document.createElement('canvas')
    const w=video?el.videoWidth:el.naturalWidth,h=video?el.videoHeight:el.naturalHeight
    if(!w||!h)throw Error('无可用画面')
    const factor=video?Math.min(680/w,450/h):Math.min(2048/w,2048/h,1)
    const width=Math.max(1,Math.round(w*factor)),height=Math.max(1,Math.round(h*factor))
    const count=video&&Number.isFinite(el.duration)&&el.duration>.1?6:1
    canvas.width=count===1?width:3*width
    canvas.height=count===1?height:2*(height+26)
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height)
    ctx.fillStyle='#222';ctx.font='16px sans-serif'
    for(let i=0;i<count;i++){
      if(count>1)await once('seeked',()=>{el.currentTime=el.duration*(i+.5)/count})
      const x=(i%3)*width,y=Math.floor(i/3)*(height+26)
      ctx.drawImage(el,x,y,width,height)
      if(count>1)ctx.fillText(el.currentTime.toFixed(2)+' s',x+4,y+height+19)
    }
    return canvas.toDataURL('image/jpeg',.86).split(',')[1]
  }finally{
    el.removeAttribute('src')
    if(video)el.load()
  }
}
async function requireSoundSupport(inputs,connection){
  if(!inputs?.some(x=>x.audio))return
  if(['api','local','configured'].includes(connection.provider))return
  if(connection.provider==='router'){
    const {rows}=await call('accounts')
    const candidates=connection.pin&&connection.pin!=='auto'?[rows[connection.pin]]:Object.values(rows)
    if(candidates.some(row=>row?.audio&&(!inputs.some(x=>x.sample)||row.vision!==false)))return
  }
  throw Error('请在「账号额度」为支持声音的 API 开启音频输入，或直连音频模型。视频也可以点击「含声音」切换为仅画面。')
}
async function prepareAssets(list){
  if(list.length>9)throw Error('每条消息最多 9 个附件')
  const inputs=[]
  for(const a of list){
    const item={id:a.id}
    if(/^(audio|video)\//.test(a.mime)){
      const {readSound}=await import('./sound.mjs')
      const media=await readSound(a,call)
      if(media.video)item.sample=await visualSample(a)
      if(media.audio)item.audio=media.audio
    }else if(a.mime.startsWith('image/')&&a.size>6*1024*1024)item.sample=await visualSample(a)
    else if(a.mime==='application/zip'||/\.(?:zip|docx|xlsx|pptx)$/i.test(a.name))item.archive=await call('assetArchive',{id:a.id})
    else if(/\.pdf$/i.test(a.name))item.text=await readPDF(a)
    inputs.push(item)
  }
  return inputs
}
let pauseRequested=false
document.getElementById('pauseAsset').onclick=()=>{pauseRequested=true;$('pauseAsset').disabled=true}
async function importOne(file){
  const meta={name:file.name,size:file.size},block=1024*1024
  let {id,offset}=await call('assetTransfer',meta)
  const status=(action,n)=>{
    $('transferProgress').value=100*n/Math.max(1,file.size)
    $('transferName').textContent=action+' · '+bytesLabel(n)+' / '+bytesLabel(file.size)+' · '+file.name
  }
  try{
    for(let i=0;i<offset;i+=block){
      if(pauseRequested)break
      status('核对断点',i)
      const buf=await file.slice(i,i+block).arrayBuffer()
      const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',buf)).toHex()
      if(!await call('assetMatch',{id,offset:i,hash})){
        await call('assetAbort',{id})
        id=await call('assetBegin',meta)
        offset=0
        toast('原文件已变化，重新导入')
        break
      }
    }
    if(offset&&!pauseRequested)toast('断点已核对，从 '+bytesLabel(offset)+' 继续')
    while(true){
      if(pauseRequested){
        const saved=await call('assetPause',{id})
        toast(saved?'已暂停，重新选择原文件可继续导入':'已取消导入')
        return null
      }
      if(offset>=file.size)break
      const bytes=new Uint8Array(await file.slice(offset,offset+block).arrayBuffer())
      await call('assetAppend',{id,offset,bytes})
      offset+=bytes.length
      status('加密保存',offset)
    }
    return await call('assetFinish',{id})
  }catch(e){
    if(await call('assetPause',{id}))throw Error('导入中断，已保留完整分块。重新选择原文件可继续。')
    throw e
  }
}
async function importAssets(files){
  if(switchingChat||!ready||window.uploading)return toast('请等待当前操作完成')
  const currentId=session.id
  const batch=Array.from(files),imported=[]
  if(batch.length+queuedAssets.length>9)return toast('每条消息最多 9 个附件')
  window.uploading=true
  $('attach').disabled=true
  pauseRequested=false
  $('transferProgress').value=0
  $('pauseAsset').disabled=$('transferBar').hidden=false
  try{
    for(const file of batch){
      const a=await importOne(file)
      if(!a)break
      imported.push(a)
    }
  }catch(e){failed(e)}
  finally{
    window.uploading=false
    $('attach').disabled=false
    $('transferBar').hidden=true
    if(imported.length&&currentId===session.id)queueAsset(...imported)
    else if(imported.length)toast('已保存到附件库')
    update()
  }
}
async function refreshStorage(){
  const s=await call('storage')
  $('dataPaths').textContent=s.home
  $('workspacePath').textContent=prefs.defaultWorkspace||info.workspace
  $('startupMode').value=prefs.startDefault?'default':'resume'
  $('defaultHere').disabled=workspace===(prefs.defaultWorkspace||info.workspace)
  $('useDraft').disabled=!prefs.defaultWorkspace
  $('chooseStorage').hidden=!profile.owner||!!s.scheduled
  $('cancelStorage').hidden=!s.scheduled
  $('locationNote').textContent=s.scheduled?'下次启动迁移至 '+s.scheduled:profile.owner?'主账户可在重启时迁移所有账户、内置项目、附件和历史。原目录保留，外部项目不移动。':'仅主账户可更改存储区。'
  const assets=await call('assetList')
  const paused=await call('assetPaused')
  const host=$('pausedAssets')
  host.replaceChildren()
  for(const a of paused){
    const row=document.createElement('div'),label=document.createElement('span')
    row.className='row'
    label.textContent='已暂停 · '+bytesLabel(a.bytes)+' / '+bytesLabel(a.size)+' · '+a.name
    label.title=a.name+' · 断点保留 7 天，重选原文件后继续'
    row.append(label,localButton('重选原文件',()=>{$('config').close();$('attachFiles').click()}),
      localButton('清除断点',async()=>{await call('assetAbort',{id:a.id});await refreshStorage()}))
    host.append(row)
  }
  $('assetUsage').textContent=assets.length+' 个文件 · '+bytesLabel(assets.reduce((n,a)=>n+a.size,0))
  $('assetLibrary').replaceChildren()
  renderAssets($('assetLibrary'),assets,'library')
}
;(()=>{
  const get=id=>document.getElementById(id)
  get('chooseWorkspace').onclick=async()=>{
    try{
      const folder=await call('pick',{defaultPath:prefs.defaultWorkspace||workspace})
      if(folder){prefs.defaultWorkspace=folder;rememberPrefs();await refreshStorage()}
    }catch(e){failed(e)}
  }
  get('defaultHere').onclick=()=>{prefs.defaultWorkspace=workspace;rememberPrefs();refreshStorage().catch(failed)}
  get('startupMode').onchange=e=>{prefs.startDefault=e.target.value==='default';rememberPrefs()}
  get('useDraft').onclick=()=>{delete prefs.defaultWorkspace;rememberPrefs();refreshStorage().catch(failed)}
  get('chooseStorage').onclick=async()=>{
    try{
      const target=await call('chooseStorage')
      if(!target||!await consent('重启后更改存储区？','下次启动时复制所有账户及内置项目，校验后切换。请预留足够空间，迁移期间勿编辑原目录。可能需要重新登录。\n'+target,'安排迁移'))return
      await call('moveStorage',{target})
      await refreshStorage()
    }catch(e){failed(e)}
  }
  get('cancelStorage').onclick=()=>call('cancelStorage').then(refreshStorage).catch(failed)
  get('assetClose').onclick=()=>get('assetView').close()
  get('assetView').onclose=()=>{
    if(!get('assetView').open){
      get('assetContent').replaceChildren()
      get('assetSave').onclick=null
      PreviewArrows.clear(get('assetView'))
    }
  }
  get('input').addEventListener('keydown',e=>removePictureKey(e))
  get('attach').onclick=()=>get('attachFiles').click()
  get('attachFiles').onchange=e=>{importAssets(e.target.files);e.target.value=''}
  document.addEventListener('dragover',e=>e.preventDefault())
  document.addEventListener('drop',e=>{
    e.preventDefault()
    if(!document.querySelector('dialog[open]')&&e.dataTransfer.files.length)importAssets(e.dataTransfer.files)
  })
  window.addEventListener('sg-attachment',async e=>{
    const token=JSON.parse(e.detail)
    if(token.error)return toast(token.error)
    if(!ready||window.uploading||switchingChat)return toast('请等待当前任务完成')
    const owner=session
    window.uploading=true
    get('attach').disabled=true
    update()
    try{
      const list=await call('assetPaste',{token,slots:9-queuedAssets.length})
      if(owner===session)queueAsset(...list)
      else toast('已保存到附件库')
    }catch(err){failed(err)}
    finally{window.uploading=false;get('attach').disabled=false;update()}
  })
  for(const field of [get('input'),get('refInput')])field.addEventListener('paste',e=>{
    const data=e.clipboardData
    if(!data)return
    const files=data.files.length?Array.from(data.files):Array.from(data.items).filter(x=>x.kind==='file').map(x=>x.getAsFile()).filter(Boolean)
    if(files.length){e.preventDefault();importAssets(files)}
  })
})()
