'use strict'
// Direct user messages only. Tool results and assistant text never trigger OS actions.
function folderIntent(text){
  if(!text||/[\r\n]/.test(text))return null
  const m=text.trim().match(/^(?:(?:请|麻烦|帮我|帮忙|给我|你|能否|能不能|直接|在(?:文件)?资源管理器(?:中|里)?|一下)\s*)*(打开|查找|找|搜索|定位到|搜|\/open|\/finddir)(?:一下|下)?\s*(.+?)\s*(?:好吗|可以吗|吧)?[。！!？?]*$/i)
  if(!m)return null
  let target=m[2].trim()
  const filename=target.replace(/^文件[：:\s]+/,'').replace(/(?:这个|该)?文件$/,'').trim().replace(/^[“"'「【]|[”"'」】]$/g,'').trim()
  if(!/^\/finddir$/i.test(m[1])&&/\.[a-z0-9]{1,12}$/i.test(filename)&&
     !/[*?"<>|\r\n]|(?:然后|并且|接着|帮我|顺便|执行命令|并打开|删除|运行脚本)|^https?:/i.test(filename))
    return {query:filename,file:true,open:/^(?:打开|\/open)$/i.test(m[1])}
  const noun=/(?:文件夹|目录|文件夹路径)$/.test(target)
  const front=/^(?:文件夹|目录)[：:\s]+/.test(target)
  if(!noun&&!front&&!m[1].startsWith('/')&&!/^[“"'「]?[a-z]:[\\/]/i.test(target))return null
  target=target.replace(/^(?:文件夹|目录)[：:\s]+/,'').replace(/(?:文件夹路径|文件夹|目录)$/,'').trim()
    .replace(/^[“"'「【]|[”"'」】]$/g,'').trim()
  if(!target||/[*?"<>|\r\n]|(?:然后|并且|接着|帮我|顺便|执行命令|并打开|删除|运行脚本)|^https?:/i.test(target))return null
  return {query:target,open:/^(?:打开|定位到|\/open)$/i.test(m[1])}
}
if(typeof module!=='undefined')module.exports={folderIntent}
function drawFolder(host,item){
  const box=document.createElement('section')
  box.className='dirResult'
  host.append(box)
  const head=actElement(box,'div','dirHead')
  head.append(lucide.createElement(lucide.icons.FolderOpen))
  actElement(head,'b','',item.message)
  box.classList.add('msg')
  if(item.at)messageTime(head,item)
  if(item.scanned)actElement(head,'small','',item.scanned.toLocaleString('en-US')+' 个目录')
  for(const dir of item.paths||[]){
    const b=actElement(box,'button','dirPath')
    const label=actElement(b,'span','',dir)
    b.append(lucide.createElement(lucide.icons.ArrowUpRight))
    b.title=item.file?'打开文件，脚本与应用仅定位':'在文件资源管理器打开'
    b.onclick=async()=>{
      b.disabled=true
      try{if(item.file)toast(await call('openDocument',{path:dir}));else{await call('revealDirectory',{path:dir});toast('已在资源管理器打开')}}
      catch(e){failed(e)}
      finally{b.disabled=false}
    }
  }
  if(item.hint)actElement(box,'div','dirHint',item.hint)
  return box
}
async function runFolder(prompt,request,turn){
  delete session.draftOnly
  if(!session.items.length&&!session.renamed)session.title=$('title').textContent=chatTitle(prompt.slice(0,34),session)
  current={local:true,hiddenTurn:true,turn:turn||crypto.randomUUID(),provider:'offline',at:Date.now()}
  if(!turn){add('user',prompt);clearSentDraft()}
  setBusy(true)
  $('stop').hidden=true
  $('route').textContent='本机文件搜索 · 不调用模型'
  const loading=drawFolder($('messages'),{message:'正在本机查找「'+request.query+'」…'})
  $('feed').scrollTop=$('feed').scrollHeight
  const item={kind:'folder',file:!!request.file,at:Date.now(),hiddenTurn:true,turn:current.turn,paths:[],message:'',text:''}
  let status='local'
  try{
    const r=await call('findDirectory',{query:request.query,file:item.file,projects:[workspace,...historyRows.map(x=>x.workspace)]})
    item.paths=r.paths
    item.scanned=r.scanned
    if(!r.paths.length){
      item.message='搜索范围内没有找到「'+request.query+'」'
      item.hint='可补充父目录，或输入 /open 加完整路径。仅查本机固定磁盘，跳过系统、隐藏和依赖目录。'
    }else if(request.open&&r.paths.length===1&&!r.approx&&!r.limited){
      if(item.file){
        item.message=await call('openDocument',{path:r.paths[0]})
      }else{
      item.message='已定位目录，点击下方路径打开'
      await call('revealDirectory',{path:r.paths[0]})
      item.message='已在资源管理器打开'
      }
    }else{
      item.message=item.file?'点击选择要打开的文件':r.approx?'找到相似目录，请选择':r.paths.length>1?'找到多个同名目录，请选择':'点击路径在资源管理器打开'
    }
    if(r.limited)item.hint='本次达到搜索范围上限。可补充父目录缩小范围。'
  }catch(e){
    status='error'
    item.message=item.paths.length?'已找到，但打开失败':'本机查找失败'
    item.hint=e.message.replace(/^Error invoking remote method.*?Error: /,'')
  }finally{
    loading.remove()
    item.at=Date.now()
    session.items.push(item)
    if(session.items.length>80)session.items.shift()
    drawFolder($('messages'),item)
    $('feed').scrollTop=$('feed').scrollHeight
    session.stats={...current,status,ms:Date.now()-current.at}
    metrics(session.stats)
    persist()
    setBusy(false)
    focusComposer()
  }
}
