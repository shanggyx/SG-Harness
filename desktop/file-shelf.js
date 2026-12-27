'use strict'
;(()=>{
 const sg=!!window.desk
 const rpc=(op,data={})=>sg?window.desk.call('fileShelf',{op,...data}):call('fileShelf',{op,...data})
 const esc=v=>String(v??'').replace(/[&<>"']/g,k=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[k]))
 const size=n=>n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KB':(n/1048576).toFixed(1)+' MB'
 const actions={type:'按类型整理',month:'按月份整理',ext:'按扩展名整理',trash:'移到可恢复区'}
 const fold=s=>s.normalize('NFKC').toLowerCase().trim()
 function open(plan={},readOnly=()=>false){
  if(document.querySelector('dialog[open]'))return
  const box=document.createElement('dialog')
  box.id='shelfDialog';box.setAttribute('aria-labelledby','shelfTitle')
  box.innerHTML='<div class="shHead"><b id="shelfTitle">整理文件</b><span>仅在本机</span><button type="button" id="shelfClose" aria-label="关闭文件整理" autofocus>×</button></div>'+
   '<div class="shBar" id="shelfActions"><button id="shelfPick">选择文件夹</button><select id="shelfMode" aria-label="整理方式">'+Object.entries(actions).map(([v,k])=>'<option value="'+v+'">'+k+'</option>').join('')+'</select><button id="shelfHistory">最近操作</button></div>'+
   '<div id="shelfRoot"></div><div id="shelfFilterRow" class="shBar" hidden><input type="search" id="shelfFilter" maxlength="140" placeholder="筛选文件名、格式或月份" aria-label="筛选文件"><button id="shelfAll">选择筛选结果</button><button id="shelfClear">清空选择</button></div>'+
   '<div id="shelfList"></div><div id="shelfHint" role="status"></div>'+
   '<div class="shFoot"><span id="shelfCount"></span><button id="shelfBack" hidden>返回</button><button id="shelfNext" hidden>预览</button><button id="shelfApply" hidden></button></div>'
  document.body.append(box)
  const get=id=>box.querySelector('#shelf'+id)
  let list=null,view='start',selection=new Set(),displayed=[],ticket=null,busy=false
  const mode=get('Mode'),q=get('Filter'),body=get('List'),hint=get('Hint')
  mode.value=Object.hasOwn(actions,plan.mode)?plan.mode:'type'
  function buttons(){
   get('Next').hidden=view!=='list'
   get('Back').hidden=view==='start'||view==='list'
   get('Apply').hidden=view!=='review'
   get('FilterRow').hidden=view!=='list'
   get('Actions').hidden=view==='review'
   get('Count').textContent=view==='list'?'已选 '+selection.size+' / '+list.items.length+' 个':view==='review'?ticket.items.length+' 个文件':''
   for(const b of box.querySelectorAll('input,button,select'))b.disabled=busy
   get('Next').disabled=busy||!selection.size||selection.size>200
   get('Apply').disabled=busy||readOnly()
  }
  function start(){
   view='start';list=null;selection.clear();q.value=''
   get('Root').textContent=''
   body.innerHTML='<div class="shBlank"><b>先选择一个本机文件夹</b><p>按类型、月份或扩展名归到子文件夹。仅处理勾选的文件，不会递归处理子目录。</p><p>移除会把文件移到原目录内的可恢复区。可从「最近操作」撤销。</p></div>'
   hint.textContent='支持常用文档、图片、音视频、压缩包和文本数据。会跳过隐藏文件和链接。'
   buttons()
  }
  function drawFiles(){
    view='list'
    const text=fold(q.value)
    displayed=list.items.filter(a=>!text||fold([a.name,a.type,a.month,a.ext].join(' ')).includes(text))
    get('Root').textContent=list.root
    body.innerHTML=displayed.map(a=>'<label class="shRow"><input type="checkbox" data-file="'+a.id+'" '+(selection.has(a.id)?'checked':'')+'><span>'+esc(a.name)+'</span><small>'+esc(a.type)+' · '+esc(a.month)+' · '+size(a.size)+'</small></label>').join('')||'<p class="shBlank">没有可选的匹配文件。</p>'
    hint.textContent='仅当前层，最多列出 2,000 份支持的文件。未列出 '+list.skipped+' 项。每次最多 200 份。'
    buttons()
  }
  function review(data){
   view='review';ticket=data
   get('Root').textContent=ticket.root
   const undo=ticket.mode==='undo'
   body.innerHTML=ticket.items.map(a=>{
    const file=esc(a.name),nested=esc(a.bucket)+' / '+file
    return '<div class="shRow shMove"><span>'+(undo?nested:file)+'</span><i>→</i><span>'+(undo?file:nested)+'</span></div>'
   }).join('')
   body.scrollTop=0
   hint.textContent=readOnly()?'当前为只读或有任务正在执行，无法移动文件。':ticket.mode==='trash'?'只移到上方可恢复区，不会永久删除。可从最近操作恢复。':'将移动列出的文件。不会覆盖同名文件。预览有效期 5 分钟。'
   get('Apply').textContent='确认'+(ticket.mode==='trash'?'移除':undo?'恢复':'整理')
   get('Apply').classList.toggle('shWarn',ticket.mode==='trash')
   buttons()
   get('Back').focus()
  }
  async function history(){
   const records=await rpc('history')
   view='history'
   get('Root').textContent='最近 20 次可撤销操作'
   body.innerHTML=records.map(r=>'<div class="shRow"><span>'+esc(r.label)+' · '+r.count+' 项'+(r.partial?' · 需核对':'')+'<small>'+esc(r.root)+' · '+esc(new Date(r.time).toLocaleString())+'</small></span><button data-undo="'+r.id+'">预览恢复</button></div>').join('')||'<div class="shBlank">没有待恢复的操作。</div>'
   hint.textContent='源位置已被占用或文件已更改时将停止恢复。'
   buttons()
  }
  async function work(f){
   if(busy||!box.open)return
   busy=true;buttons();hint.textContent='正在核对…'
   try{await f()}catch(e){hint.textContent=e.message||'操作未完成，请重新选择'}
   finally{busy=false;buttons();if(view==='review')get('Back').focus({preventScroll:true})}
  }
  get('Pick').onclick=()=>work(async()=>{
   const selected=await rpc('pick')
   if(!selected)return start()
   list=selected;selection.clear();q.value='';drawFiles()
  })
  get('History').onclick=()=>work(history)
  get('All').onclick=()=>{
   // Replacing, rather than accumulating, prevents a hidden match from being moved.
   if(displayed.length>200){hint.textContent='请先将筛选结果缩小至 200 份以内。';return}
   selection=new Set(displayed.map(a=>a.id));drawFiles()
  }
  get('Clear').onclick=()=>{selection.clear();drawFiles()}
  q.oninput=()=>{selection.clear();drawFiles()}
  mode.onchange=()=>{if(list&&view==='list'){selection.clear();drawFiles()}}
  body.onchange=e=>{
    const id=e.target.dataset.file
    if(id){if(e.target.checked)selection.add(id);else selection.delete(id);buttons()}
  }
  body.onclick=e=>{
    const id=e.target.closest('button')?.dataset.undo
    if(id)work(async()=>review(await rpc('undo',{id})))
  }
  get('Next').onclick=()=>work(async()=>review(await rpc('prepare',{mode:mode.value,token:list.token,ids:[...selection]})))
  get('Back').onclick=()=>work(async()=>{
   const undo=ticket?.mode==='undo'
   if(ticket)await rpc('cancel',{token:ticket.token})
   ticket=null
   if(undo)return history()
   if(list){selection.clear();drawFiles()}else start()
  })
  get('Apply').onclick=()=>work(async()=>{
   if(!ticket||view!=='review'||readOnly())throw Error('本次不能执行，操作已暂停')
   const result=await rpc('apply',{token:ticket.token,confirm:true})
   ticket=null;list=null;view='done';selection.clear()
   get('Root').textContent=result.root
   body.innerHTML='<div class="shBlank"><b>'+esc(result.label)+' '+result.count+' 个文件</b><p>可从最近操作查看仍可撤销的批次。</p></div>'
   hint.textContent='已在本机完成。'
   buttons()
  })
  get('Close').onclick=()=>{if(!busy)box.close()}
  box.oncancel=e=>{if(busy)e.preventDefault()}
  box.onkeydown=e=>{e.stopPropagation()}
  box.addEventListener('close',()=>{if(ticket)rpc('cancel',{token:ticket.token}).catch(()=>{});box.remove()},{once:true})
  start();box.showModal()
 }
 window.FileShelf=Object.freeze({open,intent:ShelfIntent.intent})
})()
