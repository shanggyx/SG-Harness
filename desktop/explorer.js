'use strict'
const fileKinds=[
  [/^(js|jsx|mjs|cjs|ts|tsx|vue|svelte|html?|xml|css|scss|sh|ps1|bat|py|go|rs|java|cpp|h|hpp|c|rb|sql|php|swift|kt)$/,'FileCode2','code'],
  [/^(md|markdown|mdown)$/,'BookOpen','document'],
  [/^(json|jsonl|toml|ya?ml|ini)$/,'Braces','config'],
  [/^(gif|png|webp|jpe?g|svg|ico)$/,'Image','picture'],
  [/^(csv|tsv|xlsx?)$/,'Table2','table'],
  [/^(zip|gz|rar|7z|tar)$/,'FileArchive','archive']
]
function fileKind(file){
  const name=file.path.split('/').pop()
  const ext=name.includes('.')?name.split('.').pop().toLowerCase():''
  const [,icon,kind]=fileKinds.find(([pattern])=>pattern.test(ext))||[null,'FileText','text']
  return {name,ext,icon,kind}
}
function fileTree(list,dirs=[]){
  const root=new Map()
  for(const dir of dirs){
    let branch=root
    for(const name of dir.split('/')){
      if(!branch.has(name))branch.set(name,new Map())
      branch=branch.get(name)
    }
  }
  for(const file of list){
    const parts=file.path.split('/')
    let branch=root
    for(const name of parts.slice(0,-1)){
      if(!branch.has(name))branch.set(name,new Map())
      branch=branch.get(name)
    }
    branch.set(parts.at(-1),file)
  }
  const collator=new Intl.Collator('zh-CN',{numeric:true})
  const sorted=items=>Array.from(items).sort(([a,x],[b,y])=>
    Number(y instanceof Map)-Number(x instanceof Map)||collator.compare(a,b))
    .map(([name,item])=>item instanceof Map?{name,children:sorted(item)}:{name,file:item})
  return sorted(root)
}
// Highlight only simple lexical tokens. Source never goes through innerHTML.
function fileSource(text,kind,ext){
  const code=document.createElement('div')
  code.className='fileSource'
  const hashComment=/^(py|sh|ps1|rb|ya?ml|toml)$/.test(ext)
  const tokens=/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*|#.*|\b(?:const|var|let|async|function|await|return|import|export|from|def|class|if|else|elif|for|of|in|while|break|new|raise|try|catch|except|throw|true|false|null|True|False|None)\b|\b\d+(?:\.\d+)?\b/g
  let remaining=10000
  for(const line of text.split(/\r?\n/)){
    const row=document.createElement('div'),content=document.createElement('code')
    let offset=0
    if(remaining>0&&line.length<3000&&['config','code'].includes(kind)){
      for(const match of line.matchAll(tokens)){
        const value=match[0],span=document.createElement('span')
        if(value[0]==='#'&&!hashComment||value.startsWith('//')&&hashComment)break
        span.className=/^['"]/.test(value)?(/^\s*:/.test(line.slice(match.index+value.length))?'key':'string'):
          /^(#|\/\/)/.test(value)?'comment':/^\d/.test(value)?'number':'keyword'
        span.textContent=value
        content.append(line.slice(offset,match.index),span)
        offset=match.index+value.length
        if(--remaining<=0)break
      }
    }
    content.append(line.slice(offset)||(!line?'\n':''))
    row.append(content)
    code.append(row)
  }
  return code
}
if(typeof module!=='undefined')module.exports={fileKind,fileTree}

function setupExplorer(){
  const aside=$('aside'),reader=$('fileReader'),body=$('fileBody'),tree=$('files'),resize=$('fileResize')
  const collapsed=new Set()
  let selected='',creating=false
  const absolute=rel=>workspace.replace(/[\\/]+$/,'')+'\\'+rel.replaceAll('/','\\')
  const select=rel=>{
    selected=rel
    for(const row of tree.querySelectorAll('[data-dir]'))row.setAttribute('aria-current',String(row.dataset.dir===rel))
    const where=rel||workspace
    $('add').title='新建文件 · '+where
    $('addFolder').title='新建文件夹 · '+where
  }
  function options(e,rel,dir){
    e.preventDefault()
    const menu=$('fileMenu')
    select(dir?rel:rel.split('/').slice(0,-1).join('/'))
    menu.replaceChildren()
    function action(label,fn){
      menu.append(localButton(label,()=>{menu.hidePopover();fn()}))
    }
    if(dir&&!running){
      action('新建文件',()=>create(false))
      action('新建文件夹',()=>create(true))
    }
    action('复制绝对路径',()=>copy(rel?absolute(rel):workspace,'已复制绝对路径'))
    action('复制相对路径',()=>copy(rel||'.','已复制相对路径'))
    menu.showPopover()
    menu.style.top=Math.max(4,Math.min(e.clientY,innerHeight-menu.offsetHeight-6))+'px'
    menu.style.left=Math.max(4,Math.min(e.clientX,innerWidth-menu.offsetWidth-6))+'px'
    menu.firstChild.focus()
  }
  async function create(folder){
    if(running||!ready||switchingChat||creating)return
    if(!reader.hidden)back(false)
    aside.hidden=false
    const parent=selected,owner=workspace,key=projectKey
    $('search').value=''
    for(const p of [...collapsed])if(!p||parent===p||parent.startsWith(p+'/'))collapsed.delete(p)
    draw()
    const anchor=[...tree.querySelectorAll('[data-dir]')].find(b=>b.dataset.dir===parent)
    if(parent&&!anchor)return toast('所选文件夹不在列表中，请刷新')
    const group=anchor?.nextElementSibling||tree
    const line=elem('div','treeCreate'),input=elem('input','')
    input.placeholder=folder?'文件夹名称':'文件名'
    input.setAttribute('aria-label',input.placeholder)
    line.append(icon(folder?'FolderPlus':'FilePlus2'),input)
    group.prepend(line)
    input.focus()
    line.scrollIntoView({block:'nearest'})
    input.onblur=()=>{if(!creating)line.remove()}
    input.onkeydown=async e=>{
      if(e.isComposing||e.keyCode===229)return
      e.stopPropagation()
      if(e.key==='Escape'){line.remove();anchor?.focus();return}
      if(e.key!=='Enter'||creating)return
      e.preventDefault()
      const name=input.value.trim()
      if(!name)return
      creating=true
      input.readOnly=true
      try{
        const created=await call('createEntry',{workspace:owner,projectKey:key,parent,name,folder})
        if(owner!==workspace||key!==projectKey)return
        line.remove()
        await load()
        if(owner!==workspace||key!==projectKey)return
        if(folder&&!folders.includes(created))folders.push(created)
        if(!folder&&!files.some(f=>f.path===created))files.push({path:created,size:0})
        selected=folder?created:parent
        draw()
        const row=[...tree.querySelectorAll(folder?'[data-dir]':'[data-path]')].find(b=>(folder?b.dataset.dir:b.dataset.path)===created)
        row?.scrollIntoView({block:'nearest'})
        if(folder)row?.focus()
        else await edit(created)
      }catch(e){failed(e);input.readOnly=false;input.focus();input.select()}
      finally{creating=false}
    }
  }
  let path='',request=0,currentFile,scroll=0,expanded=false
  const icon=name=>lucide.createElement(lucide.icons[name])
  const elem=(tag,cls,text='')=>{
    const node=document.createElement(tag)
    node.className=cls;node.textContent=text
    return node
  }
  function width(value){
    aside.style.setProperty('--files-width',value+'px')
    resize.setAttribute('aria-valuenow',String(Math.round(value)))
  }
  function setWide(on){
    expanded=on
    aside.classList.toggle('wide',on)
    $('fileExpand').setAttribute('aria-pressed',String(on))
    $('fileExpand').replaceChildren(icon(on?'Minimize2':'Maximize2'))
    $('fileExpand').title=on?'恢复宽度':'展开预览'
    $('fileExpand').setAttribute('aria-label',$('fileExpand').title)
  }
  const clamp=n=>Math.round(Math.max(290,Math.min(n,innerWidth*.59)))
  function rememberWidth(){
    prefs.filesWidth=clamp(aside.offsetWidth)
    width(prefs.filesWidth)
    rememberPrefs()
  }
  if(prefs.filesWidth)width(clamp(prefs.filesWidth))
  resize.onpointerdown=e=>{
    if(e.button!==0)return
    resize.setPointerCapture(e.pointerId)
    aside.classList.add('resizing')
  }
  resize.onpointermove=e=>{
    if(!resize.hasPointerCapture(e.pointerId))return
    if(expanded)setWide(false)
    width(clamp(innerWidth-e.clientX))
  }
  resize.onlostpointercapture=()=>{aside.classList.remove('resizing');rememberWidth()}
  resize.ondblclick=()=>{setWide(false);delete prefs.filesWidth;aside.style.removeProperty('--files-width');rememberPrefs()}
  resize.onkeydown=e=>{
    if(!['ArrowLeft','ArrowRight'].includes(e.key))return
    e.preventDefault()
    const value=aside.offsetWidth+(e.key==='ArrowRight'?-32:32)
    setWide(false);width(clamp(value));rememberWidth()
  }
  function open(){
    closeActivity()
    aside.hidden=false
    back(false)
    $('search').focus()
  }
  function back(focus=true){
    request++
    const last=path
    path='';currentFile=null
    reader.hidden=true
    setWide(false)
    body.replaceChildren()
    tree.scrollTop=scroll
    if(focus){
      const button=[...tree.querySelectorAll('[data-path]')].find(b=>b.dataset.path===last)
      ;(button||$('search')).focus({preventScroll:true})
    }
  }
  function draw(){
    const q=$('search').value.trim().toLowerCase()
    const list=files.filter(f=>f.path.toLowerCase().includes(q))
    $('fileCount').textContent=q?list.length+' / '+files.length:String(files.length)
    $('fileLimit').hidden=files.length<400
    const fragment=document.createDocumentFragment()
    function folder(parent,label,items,key){
      const button=localButton(''),group=elem('div','treeGroup')
      const fold=()=>{
        const closed=button.getAttribute('aria-expanded')==='true'
        if(!q)closed?collapsed.add(key):collapsed.delete(key)
        button.setAttribute('aria-expanded',String(!closed))
        group.hidden=closed
      }
      button.className='treeFolder'
      button.setAttribute('aria-expanded',String(!q&&collapsed.has(key)))
      button.dataset.dir=key
      button.onclick=()=>{select(key);fold()}
      button.oncontextmenu=e=>options(e,key,true)
      button.title=key||workspace
      button.append(icon('ChevronRight'),icon('Folder'),icon('FolderOpen'),elem('span','treeName',label))
      fold()
      parent.append(button,group)
      for(const {name,children,file} of items){
        if(children){folder(group,name,children,key?key+'/'+name:name);continue}
        const type=fileKind(file)
        const entry=localButton('',()=>read(file))
        entry.dataset.path=file.path
        entry.oncontextmenu=e=>options(e,file.path,false)
        entry.className='treeFile '+type.kind
        entry.title=file.path+' · '+bytesLabel(file.size)
        entry.setAttribute('aria-current',String(file.path===path))
        entry.append(icon(type.icon),elem('span','treeName',name),elem('small','',bytesLabel(file.size)))
        group.append(entry)
      }
    }
    const dirs=folders.filter(d=>d.toLowerCase().includes(q))
    if(list.length||dirs.length)folder(fragment,$('project').textContent,fileTree(list,dirs),'')
    else{
      const empty=elem('div','filesEmpty')
      empty.append(icon(q?'SearchX':'FolderOpen'),elem('b','',q?'没有匹配的文件':'项目中还没有文件'))
      empty.append(localButton(q?'清空搜索':'打开其他项目',()=>{
        if(!q)return $('folder').click()
        $('search').value='';draw();$('search').focus()
      }))
      fragment.append(empty)
    }
    tree.replaceChildren(fragment)
    select(selected)
  }
  function render(rich){
    const {text,formatted,kind,ext}=currentFile
    $('fileRich').setAttribute('aria-pressed',String(rich))
    $('fileRaw').setAttribute('aria-pressed',String(!rich))
    $('fileWrap').hidden=rich&&kind==='document'
    body.replaceChildren()
    if(rich&&kind==='document'){
      const page=elem('div','fileDocument')
      renderMarkdown(page,text)
      body.append(page)
    }else body.append(fileSource(rich?formatted:text,kind,ext))
    body.scrollTo(0,0)
  }
  function notice(title,detail){
    const box=elem('div','filesEmpty')
    box.append(icon('FileQuestion'),elem('b','',title),elem('span','',detail))
    body.replaceChildren(box)
  }
  async function read(file,restore=false){
    const token=++request
    const {name,ext,kind,icon:glyph}=fileKind(file)
    const raw=restore&&$('fileRaw').getAttribute('aria-pressed')==='true'
    const top=restore?body.scrollTop:0
    if(!path)scroll=tree.scrollTop
    select(file.path.split('/').slice(0,-1).join('/'))
    path=file.path
    currentFile=null
    reader.hidden=false
    for(const b of tree.querySelectorAll('[data-path]'))b.setAttribute('aria-current',String(b.dataset.path===path))
    $('fileName').replaceChildren(icon(glyph),elem('span','',name))
    $('fileName').className=kind
    $('fileName').title=file.path
    $('fileCrumb').textContent=[$('project').textContent,...path.split('/').slice(0,-1)].join('  /  ')
    $('fileCrumb').title=file.path
    $('fileInfo').textContent=bytesLabel(file.size)
    $('fileType').textContent=ext.toUpperCase().slice(0,14)||'文件'
    for(const key of ['fileFormats','fileWrap','fileEdit','fileCopy'])$(key).hidden=true
    body.replaceChildren(elem('div','fileLoading','读取中…'))
    if(!restore)$('fileBack').focus({preventScroll:true})
    if(file.picture){
      if(file.size>100*1024*1024)return notice('图片较大','侧栏支持 100 MB 以内的项目图片')
      const a={id:file.picture,name,mime:'image/*',size:file.size}
      const btn=localButton(''),img=document.createElement('img')
      btn.className='filePhoto'
      bindPicture(btn,a)
      img.alt=name
      img.onload=()=>{if(request===token)$('fileInfo').textContent=img.naturalWidth+' × '+img.naturalHeight+' px  ·  '+bytesLabel(file.size)}
      img.onerror=()=>{if(request===token)notice('图片不可用','请刷新文件列表，检查格式或路径。')}
      img.src=mediaURL(a)
      btn.append(img)
      body.replaceChildren(btn)
      return
    }
    if(file.size>512000)return notice('文件较大','文本预览上限为 512 KB')
    try{
      const {text}=await call('read',{path})
      if(token!==request)return
      const lines=text.split('\n').length
      let formatted
      if(ext==='json')try{formatted=JSON.stringify(JSON.parse(text),null,2)}catch{}
      const canFormat=kind==='document'||formatted!=null
      $('fileInfo').textContent=lines.toLocaleString()+' 行  ·  UTF-8  ·  '+bytesLabel(file.size)
      $('fileEdit').hidden=$('fileCopy').hidden=false
      $('fileFormats').hidden=!canFormat||!text||lines>12000||formatted?.split('\n').length>12000
      $('fileRich').textContent=kind==='document'?'预览':'格式化'
      currentFile={text,formatted,kind,ext}
      if(lines>12000||formatted?.split('\n').length>12000)return notice('行数过多','可使用右上角的编辑按钮查看原文。')
      if(!text){body.replaceChildren(elem('div','filesEmpty','空文件'));return}
      render(canFormat&&!raw)
      body.scrollTop=top
    }catch{
      if(token===request)notice('暂时无法预览','支持 UTF-8 文本和 PNG、JPEG、GIF、WebP 图片。')
    }
  }
  function refresh(){
    if(tree.querySelector('.treeCreate input:focus'))return
    if(aside.hidden&&!path){
      tree.replaceChildren()
      return
    }
    draw()
    if(!path)return
    const file=files.find(f=>f.path===path)
    if(file)read(file,true)
    else back(false)
  }
  function reset(){
    selected='';scroll=0;collapsed.clear();back(false)
  }
  $('fileRaw').onclick=()=>render(false)
  $('fileRich').onclick=()=>render(true)
  $('fileBack').onclick=()=>back()
  $('fileExpand').onclick=()=>setWide(!expanded)
  $('fileWrap').onclick=()=>$('fileWrap').setAttribute('aria-pressed',String(!body.classList.toggle('nowrap')))
  $('fileEdit').onclick=()=>edit(path)
  const copy=async(text,msg)=>{
    try{await call('copyMessage',{text});toast(msg)}catch(err){failed(err)}
  }
  $('fileCopy').onclick=()=>copy(currentFile.text,'已复制文件内容')
  $('fileAbsolute').onclick=()=>copy(absolute(path),'已复制绝对路径')
  tree.onclick=e=>{if(e.target===tree)select('')}
  $('filePathCopy').onclick=()=>copy(path,'已复制相对路径')
  $('fileStats').onclick=()=>{const b=$('fileStats');b.setAttribute('aria-expanded',String(b.getAttribute('aria-expanded')!=='true'))}
  new MutationObserver(()=>{
    if(!aside.hidden&&!tree.hasChildNodes())draw()
  }).observe(aside,{attributes:true,attributeFilter:['hidden']})
  $('browseFiles').onclick=open
  $('fileClose').onclick=$('hideFiles').onclick=()=>{aside.hidden=true;focusComposer()}
  $('search').oninput=draw
  $('search').onkeydown=e=>{
    if(e.isComposing)return
    if(e.key==='Enter')tree.querySelector('.treeFile')?.click()
    if(e.key==='Escape'&&$('search').value){
      e.preventDefault();$('search').value='';draw()
    }
  }
  document.addEventListener('keydown',e=>{
    if(e.key!=='Escape'||e.defaultPrevented||e.isComposing||aside.hidden||document.querySelector('dialog[open],:popover-open'))return
    if(!reader.hidden)back()
    else if(aside.contains(e.target)&&!$('search').value)$('hideFiles').click()
  })
  return {open,refresh,reset,create}
}
