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
function previewAsset(a){
  $('assetTitle').textContent=a.name
  $('assetSize').textContent=a.size==null?'项目图片':bytesLabel(a.size)
  const kind=a.mime.split('/')[0]
  const pane=$('assetContent'),dialog=$('assetView')
  dialog.classList.toggle('imageLightbox',kind==='image')
  dialog.classList.remove('original')
  if(kind==='image')$('assetSize').textContent+='  ·  双击缩放  ·  右键更多  ·  Esc 关闭'
  pane.replaceChildren()
  if(['image','audio','video'].includes(kind)){
    const el=document.createElement(kind==='image'?'img':kind)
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
  $('assetView').showModal()
}
function drawQueue(){
  $('attached').replaceChildren()
  $('attachTray').hidden=!queuedAssets.length
  renderAssets($('attached'),queuedAssets,'queue')
  $('shareNote').textContent='发送时将图片、文档正文和 ZIP 摘录交给本轮模型 · 合计最多 24 MB · 不写入项目'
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
    if(queuedAssets.length>=8){toast('每条消息最多 8 个附件');break}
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
    if(doc.numPages>100)throw Error('超过 100 页，请拆分 PDF')
    for(let i=1;i<=doc.numPages;i++){
      const page=await doc.getPage(i)
      const lines=await page.getTextContent()
      const body=lines.items.map(x=>(x.str||'')+(x.hasEOL?'\n':' ')).join('').trim()
      if(body)text+='\n[p.'+i+'] '+body
      page.cleanup()
      if(text.length>40000)throw Error('PDF 正文超过 4 万字符，请拆分')
    }
    if(!text)throw Error('未发现可提取文字，扫描件请以图片发送')
    return text
  }finally{clearTimeout(timer);await task.destroy()}
}
async function prepareAssets(list){
  if(list.reduce((n,a)=>n+a.size,0)>24*1024*1024)throw Error('每轮分析上限为 24 MB，请分批发送')
  const inputs=[]
  for(const a of list){
    const item={id:a.id}
    if(/\.pdf$/i.test(a.name))item.text=await readPDF(a)
    inputs.push(item)
  }
  return inputs
}
async function importAssets(files){
  if(running||!ready||window.uploading)return toast('请等待当前任务完成')
  const currentId=session.id
  const batch=Array.from(files),imported=[]
  if(batch.length+queuedAssets.length>8)return toast('每条消息最多 8 个附件')
  window.uploading=true
  $('attach').disabled=true
  try{
    for(const file of batch){
      const id=await call('assetBegin',{name:file.name,size:file.size})
      try{
        const block=1024*1024
        for(let offset=0;offset<file.size;offset+=block){
          const bytes=new Uint8Array(await file.slice(offset,offset+block).arrayBuffer())
          await call('assetAppend',{id,offset,bytes})
          $('route').textContent='加密保存 '+file.name+' · '+((offset+bytes.length)*100/file.size).toFixed(2)+'%'
        }
        const a=await call('assetFinish',{id})
        imported.push(a)
      }catch(e){await call('assetAbort',{id});throw e}
    }
  }catch(e){failed(e)}
  finally{
    window.uploading=false
    $('attach').disabled=false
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
    if(!get('assetView').open)get('assetContent').replaceChildren()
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
    if(!ready||window.uploading||running||switchingChat)return toast('请等待当前任务完成')
    const owner=session
    window.uploading=true
    get('attach').disabled=true
    update()
    try{
      const list=await call('assetPaste',{token,slots:8-queuedAssets.length})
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
