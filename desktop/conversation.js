'use strict'
// One display-only renderer for drafts, user messages and model responses.
const replyPictures=[]
const chatMarkdown = new marked.Marked({gfm:true,breaks:true,renderer:{
  checkbox({checked}){return checked?'☑ ':'☐ '},
  html(token){return token.text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')},
  image(token){return '<span data-picture="'+(replyPictures.push({alt:token.text,href:token.href})-1)+'"></span>'}
}})
const mathParser=mathMarkdown(chatMarkdown)
function renderMarkdown(node,text,item){
  replyPictures.length=0
  node.classList.add('markdown')
  try{
    const fragment=DOMPurify.sanitize(mathParser.parse(text),{
      ALLOWED_TAGS:['p','br','strong','em','del','ul','ol','li','h1','h2','h3','h4','h5','h6','hr','span','a','blockquote','pre','code','table','thead','tbody','tr','th','td'],
      ALLOWED_ATTR:['href','title','start','data-eq','data-picture'],ALLOW_DATA_ATTR:false,ALLOW_ARIA_ATTR:false,RETURN_DOM_FRAGMENT:true
    })
    for(const a of fragment.querySelectorAll('a')){
      const href=a.getAttribute('href')||''
      if(!/^https?:\/\//i.test(href)){a.replaceWith(...a.childNodes);continue}
      a.title=href
      a.addEventListener('click',ev=>{
        ev.preventDefault()
        if(ev.isTrusted)call('openLink',{href}).catch(failed)
      })
    }
    for(const li of fragment.querySelectorAll('li'))if(/^[☑☐] /.test(li.textContent))li.classList.add('mdTask')
    mathParser.render(fragment)
    if(chatToken.test(text))decorateReferences(fragment)
    for(const target of fragment.querySelectorAll('span[data-picture]')){
      const picture=replyPictures[Number(target.dataset.picture)]
      target.textContent=picture?.alt||'图片'
      if(picture&&node.classList.contains('bot')&&!item?.excluded)replyImage(target,picture,item)
    }
    node.replaceChildren(fragment)
  }catch{node.textContent=text}
}
const cliModels=['codex','agy','cursor','t3']
const enabledMode=id=>['auto','fast','balanced','thorough'].includes(id)
function needsApiKey(url){
  try{return !['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname)}
  catch{return true}
}
function safeSelection(option=selectionForChat()){
  const {connection:conn,mode,permission}=option
  const {provider,model,url}=conn
  const selection={provider,mode,permission}
  if(provider==='router'&&conn.pin)selection.pin=conn.pin
  if(model)selection.model=model
  if(url){
    try{
      const parsed=new URL(url)
      if(!parsed.username&&!parsed.password&&!parsed.search&&!parsed.hash)selection.url=url
    }catch{}
  }
  return selection
}
function rememberView(){
  if(!ready||!workspace||!session)return
  const state={...safeSelection(),id:session.id,workspace,projectKey:session.projectKey,noHistory:!!session.noHistory,focus:session.focus}
  // Use the signed-in account vault, never localStorage or the raw connection.
  privateHistory.setItem('lastView',JSON.stringify([state]))
}
function restoreChoice(view,sameProject){
  const id=Object.hasOwn(labels,view.provider)?view.provider:'router'
  conn={provider:id}
  if(id==='router'&&view.pin)Object.assign(conn,{pin:view.pin,model:view.model||'指定账号'})
  if(cliModels.includes(id)&&view.model)conn.model=view.model
  if(id==='api'||id==='local'){
    Object.assign(conn,{url:view.url||'',model:view.model||'',key:''})
    drafts[id]=conn
  }
  $('mode').value=enabledMode(view.mode)?view.mode:'auto'
  permission=view.permission==='readonly'?'readonly':
    (sameProject&&id==='codex'&&view.permission==='full'?'full':'default')
  readonly=permission==='readonly'
}
async function restoreView(cache){
  const saved=JSON.parse(privateHistory.getItem('lastView')||'[]')[0]
  const row=saved?historyRows.find(x=>x.id===saved.id&&x.workspace===saved.workspace):historyRows[0]
  const location=prefs.startDefault?(prefs.defaultWorkspace||info.workspace):(saved?.workspace||row?.workspace)
  let missing=false
  try{await load(location||prefs.defaultWorkspace,null,!!cache)}
  catch(e){
    missing=true
    try{await load(prefs.defaultWorkspace||info.workspace)}
    catch{await load(info.workspace)}
  }
  const changed=saved?.workspace===workspace&&saved?.projectKey&&saved.projectKey!==projectKey
  const same=!missing&&workspace===saved?.workspace&&!!projectKey&&!changed&&!!saved.projectKey
  if(saved)restoreChoice(saved,same&&!prefs.startDefault)
  // An empty conversation has a view but no persisted messages yet.
  const prior=row||(same&&saved.id?{id:saved.id,workspace,title:'新会话',items:[],noHistory:!!saved.noHistory,focus:saved.focus}:null)
  const selected=!prefs.startDefault&&!missing&&!changed&&prior?.workspace===workspace?prior:null
  await readJournal(selected,cache&&selected===cache.prior?cache.record:undefined)
  ready=true
  reset(selected,true)
  if(missing)toast('项目不可用，已打开备用工作区，历史会话仍保留。')
  else if(changed)toast('项目目录已替换，已打开新会话并重置完全访问。')
  else if(saved?.permission==='full'&&!same&&!prefs.startDefault)toast('项目身份已变化，完全访问已重置。')
}
function workerName(provider,model){
  const name=labels[provider]||'助手'
  return model&&model!=='default'&&model!==name?name+' · '+model:name
}
function oldSource(row,m){
  if(m.source)return m.source
  if(m.old)return '助手'
  try{
    const [p,,model]=JSON.parse(row.scope)
    if(Object.hasOwn(labels,p))return workerName(p,model)
  }catch{}
  return row.scope?.startsWith('router/')?'Agent Router':'助手'
}
function positionAccess(){
  const anchor=$('readonly').getBoundingClientRect(),menu=$('accessMenu')
  menu.style.maxHeight=Math.max(80,anchor.top-20)+'px'
  menu.style.left=Math.max(10,Math.min(anchor.left,innerWidth-menu.offsetWidth-10))+'px'
  menu.style.top=Math.max(10,anchor.top-menu.offsetHeight-8)+'px'
}
function setupAccessMenu(){
  const anchor=$('readonly'),menu=$('accessMenu')
  menu.addEventListener('beforetoggle',e=>{
    if(e.newState==='open')requestAnimationFrame(()=>{if(menu.matches(':popover-open'))positionAccess()})
  })
  menu.addEventListener('toggle',()=>{
    const visible=menu.matches(':popover-open')
    anchor.setAttribute('aria-expanded',String(visible))
    if(visible)positionAccess()
  })
  window.addEventListener('resize',()=>{if(menu.matches(':popover-open'))positionAccess()})
  menu.addEventListener('keydown',e=>{
    if(!['ArrowUp','ArrowDown'].includes(e.key))return
    e.preventDefault()
    const list=[...menu.querySelectorAll('[data-access]:enabled')]
    const at=list.indexOf(document.activeElement),up=e.key==='ArrowUp'
    list[at===-1?(up?list.length-1:0):(at+(up?-1:1)+list.length)%list.length].focus()
  })
}
