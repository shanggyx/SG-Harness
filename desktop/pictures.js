'use strict'
async function copyAsset(a,image){
  await call('assetCopy',{id:a.id,image})
  toast(image?'图片已复制':'已复制文件，请在 10 分钟内粘贴，退出或切换账户后失效')
}
function zoomPicture(){
  const original=$('assetView').classList.toggle('original')
  const pane=$('assetContent')
  pane.scrollTo((pane.scrollWidth-pane.clientWidth)/2,(pane.scrollHeight-pane.clientHeight)/2)
  return original
}
function pictureMenu(e,a,open){
  const source=e.currentTarget
  e.preventDefault()
  e.stopPropagation()
  $('pictureMenu')?.remove()
  const menu=document.createElement('div')
  menu.id='pictureMenu'
  menu.popover='auto'
  menu.setAttribute('role','menu')
  menu.setAttribute('aria-label','图片操作')
  const add=(label,glyph,action)=>{
    const button=localButton('',async event=>{
      event.stopPropagation()
      menu.hidePopover()
      try{await action()}catch(err){failed(err)}
    })
    button.setAttribute('role','menuitem')
    button.append(lucide.createElement(lucide.icons[glyph]),label)
    menu.append(button)
  }
  if(open)add($('assetView').classList.contains('original')?'适应窗口':'原始尺寸','Scaling',zoomPicture)
  else add('查看大图','Expand',()=>openPhoto(source,a))
  add('复制图片','Copy',()=>copyAsset(a,true))
  add('复制文件','Files',()=>copyAsset(a,false))
  add('复制文件名','Text',async()=>{await call('copyMessage',{text:a.name});toast('已复制文件名')})
  add('图片另存为…','Download',async()=>{if(await call('assetExport',{id:a.id}))toast('图片已导出')})
  if(open)add('关闭图片','X',()=>$('assetView').close())
  menu.onkeydown=ev=>{
    if(!['ArrowUp','ArrowDown'].includes(ev.key))return
    ev.preventDefault()
    const options=[...menu.children]
    options[(options.indexOf(document.activeElement)+(ev.key==='ArrowUp'?-1:1)+options.length)%options.length].focus()
  }
  menu.ontoggle=ev=>{if(ev.newState==='closed')menu.remove()}
  const host=e.currentTarget.closest('dialog')||document.body
  host.append(menu)
  menu.showPopover()
  menu.style.left=Math.max(6,Math.min(e.clientX,innerWidth-menu.offsetWidth-8))+'px'
  menu.style.top=Math.max(6,Math.min(e.clientY,innerHeight-menu.offsetHeight-8))+'px'
  menu.firstChild.focus({preventScroll:true})
}
// Thumbnail bindings live only as long as their DOM node. Resolve a group
// at open time so deleted attachments and other sessions cannot reappear.
const boundPhotos=new WeakMap()
function openPhoto(node,a){
  const owner=profile.generation,project=projectKey
  let images
  if(node.classList.contains('filePhoto')){
    images=files.filter(f=>f.picture&&f.size<=100*1024*1024)
      .map(f=>({id:f.picture,name:f.path.split(/[\\/]/).pop(),size:f.size,mime:'image/*'}))
  }else{
    const area=node.closest('#messages')||node.closest('.assetList')
    images=area?[...area.querySelectorAll('[data-view-photo]')].filter(b=>b.checkVisibility())
      .map(b=>boundPhotos.get(b)).filter(x=>x&&!x.broken):[a]
  }
  const index=images.findIndex(t=>t===a)
  const pos=index<0?images.findIndex(t=>t.id===a.id):index
  const active=()=>owner===profile.generation&&projectKey===project&&node.isConnected
  if(pos<0||!active())return previewAsset(a)
  previewAsset(a,{images,pos,active})
}
function bindPicture(node,a,queued=false,open=false){
  if(!open){boundPhotos.set(node,a);node.dataset.viewPhoto=''}
  node.title=a.name+' · '+(open?'双击缩放':queued?'双击查看':'单击查看')+' · 右键更多'
  node.oncontextmenu=e=>pictureMenu(e,a,open)
  if(open){
    node.draggable=false
    node.ondblclick=zoomPicture
  }else if(queued){
    node.onclick=null
    node.ondblclick=()=>openPhoto(node,a)
    node.onkeydown=e=>{
      if(e.key==='Enter'||e.key===' '){e.preventDefault();openPhoto(node,a)}
    }
  }else node.onclick=()=>openPhoto(node,a)
}
{
  const viewer=document.getElementById('assetView')
  viewer.onclick=e=>{
    if(viewer.classList.contains('imageLightbox')&&!e.target.closest('img,#pictureMenu,#assetSave,.gallery-nav'))viewer.close()
  }
  viewer.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&viewer.classList.contains('imageLightbox')){
      e.preventDefault()
      e.stopPropagation()
      viewer.close()
    }
  },true)
}
function drawReplyImage(node,a){
  const button=localButton(''),image=document.createElement('img')
  button.className='replyImage'
  image.alt=node.textContent
  image.loading='lazy'
  image.onerror=()=>button.replaceWith(document.createTextNode(image.alt+'（无法加载图片）'))
  image.src=mediaURL(a)
  button.append(image)
  bindPicture(button,a)
  const anchor=node.closest('a')
  if(anchor){node.remove();anchor.after(button)}
  else node.replaceWith(button)
}
function resolveProjectImage(node){
  if(node.dataset.project!==projectKey)return
  const file=files.find(f=>f.picture&&f.path.replaceAll('\\','/')===node.dataset.file)
  if(file)drawReplyImage(node,{id:file.picture,name:file.path.split(/[\\/]/).pop(),size:file.size,mime:'image/*'})
}
function updateReplyImages(){
  for(const node of $('messages').querySelectorAll('[data-file][data-project]'))resolveProjectImage(node)
}
function replyImage(node,{href},item){
  let name
  try{name=decodeURIComponent(href).replaceAll('\\','/').replace(/^\.\//,'')}catch{return}
  if(!item?.turn||!name||name.split('/').includes('..'))return
  const assets=session.items.filter(m=>m.turn===item.turn).flatMap(m=>m.attachments||[])
  const match=assets.find(a=>a.mime.startsWith('image/')&&(name===a.name||name===a.id||name===mediaURL(a)))
  if(match)return drawReplyImage(node,match)
  const root=workspace.replaceAll('\\','/')+'/'
  if(name.startsWith(root))name=name.slice(root.length)
  if(!/\.(png|jpe?g|webp|gif)$/i.test(name)||name.startsWith('/')||name.includes(':'))return
  node.dataset.file=name
  node.dataset.project=projectKey
  resolveProjectImage(node)
}
