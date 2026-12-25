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
// Resolve references only from the current user's request and earlier local lookups.
// Never interpret model text, config values or filenames as instructions.
function inspectionIntent(input,items=[]){
  if(typeof input!=='string'||input.length>600||/[\r\n;&|<>]|https?:|(?:删除|重命名|写入|修改|替换|并打开|然后|执行脚本|如何|怎么用|编写|示例代码|实现一个|为什么|不要|不用工具)/i.test(input))return null
  const text=input.trim().replace(/[。！!？?]+$/,'')
  const strip=s=>s.trim().replace(/^[“"'「【]|[”"'」】]$/g,'').trim()
  if(/^\/ls$/i.test(text))return {action:'list',query:'.'}
  const list=text.match(/^\/(?:ls|files)\s+(.+)$/i)
  if(list&&(/^\/ls\s/i.test(text)||/^[a-z]:[\\/]/i.test(strip(list[1]))))return {action:'list',query:strip(list[1])}
  if(/^\/(?!refs?\s)/i.test(text))return null
  const last=items.slice(-16).findLast(m=>m.kind==='folder'&&!m.excluded&&!m.old)
  const previous=last?.query||items.find(m=>last?.turn&&m.turn===last.turn&&m.kind==='user')?.text?.match(/([\w.-]+\.[a-z0-9]{1,12})/i)?.[1]
  const basename=s=>s?.split(/[\\/]/).at(-1)
  const subject=text.replace(/^(?:(?:请|你|麻烦|帮我|帮忙|给我|能否|能不能|帮我把|直接|我想|可以|能|再)\s*)+/,'')
  const refs=subject.match(/^\/refs?\s+(?:"([^"]+)"|(\S+))\s+(.+)$/i)
  if(refs)return {action:'refs',scope:refs[1]||refs[2],query:strip(refs[3])}
  const drive=subject.match(/([a-z])\s*盘/i)?.[1]?.toUpperCase()
  const obs=/\bobs(?:[- ]?studio)?\b/i.test(subject)
  const config=/(配置|场景|引用|用的|用了|使用的|素材|图片源|来源|指向|图像源)/.test(subject)||obs&&/设置|在哪|路径|哪张|标志|图标|图片/.test(subject)
  if(config&&!/^(?:打开|启动|运行)/.test(subject)){
    const scopePath=subject.match(/["“]([a-z]:[\\/][^"”]+)["”]|([a-z]:[\\/][^，,。]*?)(?=下的|里的|中的|目录|文件夹|[，,\s])/i)
    const app=subject.match(/(?:^|在|查找|看看|检查|搜索|查下|查一下|[\s，,])([a-z][\w.+-]{1,36})\s*(?:里|中|内|下)?的?\s*(?:配置|场景|引用|使用|用[的了])/i)
    const scope=obs?'OBS':scopePath?.[1]||scopePath?.[2]||app?.[1]||(/(?:项目|工作区|当前目录)/.test(subject)?'.':null)
    const files=[...subject.matchAll(/(?:^|[^\w.-])([\w.-]+\.[a-z0-9]{1,12})(?![\w.-])/gi)]
    const query=files.at(-1)?.[1]||(/这个|那个|哪个|刚才|上面|上一[个条]|哪张|该文件/.test(subject)&&(last?.file||last?.action==='refs')?basename(previous):'')
    if(scope&&query&&/哪个|哪张|哪一个|哪个文件|看看|查看|查|找|搜|引用|用的|用了|指向|路径|位置|有没有|有这个|在哪|是否|定位|好像|确定|确认/.test(subject)){
      return {action:'refs',scope,query}
    }
    if(scope&&!query&&/配置(?:文件|目录|路径)?\s*(?:在哪|位置|路径|放在|目录)|(?:列出|查看|找|搜索|定位).*配置(?:文件|目录)?$/.test(subject))return {action:'configs',scope,query:scope}
  }
  if(/^(?:打开|启动|运行|编程|解释|分析|总结|介绍|讨论|描述)/.test(subject))return null
  const cleaned=subject.replace(/^(?:在\s*)?[a-z]\s*盘(?:上|里|中|下)?的?\s*/i,'')
    .replace(/(?:在\s*)?[a-z]\s*盘(?:上|里|中|下)?的?\s*/i,'').trim()
  if(drive){
    const found=cleaned.match(/^(?:找|搜|查找|查|搜索|定位)(?:一下|一找|一搜|下)?\s*(.+?)(?:这个)?(?:文件夹|目录|文件)?$/)
    if(found&&!/[，,]/.test(found[1])){
      const query=strip(found[1])
      return {action:'find',query,drive,file:/\.[a-z0-9]{1,12}$/i.test(query)}
    }
  }
  const prefix=/^(?:列一下|列一列|列出|列下|列举|展示|显示|查看|看一下|看看|看下|浏览|枚举|查一下|查查|ls\s+|dir\s+|Get-ChildItem\s+)\s*/i
  const ends=/(?:文件夹|目录|路径)?(?:里(?:面)?|下(?:面)?|中|内)(?:都有|有|包含|的|是)?(?:哪些|什么|啥|所有|全部)?(?:文件和文件夹|文件夹和文件|文件夹|文件|目录|内容|东西)?$|(?:有哪些|有什么)(?:文件夹|文件|目录|内容)|(?:文件列表|目录列表|目录结构)$/
  if(!prefix.test(cleaned)&&!/(?:文件|目录|工作区|[a-z]:[\\/]|有哪些|有什么|内容)/i.test(cleaned)&&!drive)return null
  if(!prefix.test(cleaned)&&!ends.test(cleaned)&&!(drive&&!cleaned))return null
  let name=cleaned.replace(prefix,'').replace(/^(?:一下|出|在|把)\s*/,'').trim()
  name=name.replace(/(?:文件夹|目录)的内容$/,'目录').replace(/(?:的)?(?:所有|全部)?子(?:目录|文件夹)$/,'目录')
    .replace(/(?:的)?(?:所有|全部)(文件夹|文件)$/,'下的所有$1')
  const plain=ends.test(name)
  name=name.replace(ends,'').replace(/(?:下的|里的|中的|的)?(?:文件夹|目录|文件列表|目录结构)$/,'').trim()
  if(!plain&&!/文件夹|目录|工作区|当前项目|^[a-z]:[\\/]|^(?:ls|dir|Get-ChildItem)\s/i.test(cleaned)&&!drive)return null
  if(/[，,]|报错|原因|分析|总结|解释|怎么|能否|配置项|(?:并|再|且)(?:查看|列出|读取|处理|检查|找)/.test(name))return null
  let query=strip(name)
  if(/^(?:这|这个|该|刚才的|上面的|这里|刚才那个)$/.test(query)){
    query=last?.action==='list'&&!last.choose?last.message:last&&!last.file&&last.paths?.length===1?last.paths[0]:'.'
  }
  if(drive&&!/^[a-z]:/i.test(query))query=query.replace(/\s*(?:下的|里面的|中的)\s*/g,'/')
  if(!/[\\/]/.test(query))query=query.replace(/(?:下面|里面|下|里|中)的?$/,'').trim()
  if(!query||/^(?:当前|本|项目|这个项目|本项目|当前项目|当前工作区|工作区|项目根|当前项目根|根|默认工作区)$/.test(query))query=drive?drive+':\\':'.'
  return {action:'list',query,drive,only:/文件夹和文件|文件和文件夹/.test(cleaned)?'':/(?:子目录|子文件夹|(?:所有|哪些|什么|的)文件夹)$/.test(cleaned)?'dirs':/(?:所有|哪些|什么|的)文件$/.test(cleaned)?'files':''}
}
function localIntent(text){
  const row=typeof session==='undefined'?null:session
  const prior=row&&!row.noHistory?(typeof pendingEdit!=='undefined'&&pendingEdit?row.items.slice(0,row.items.findIndex(m=>m.turn===pendingEdit.turn)):row.items):[]
  return inspectionIntent(text,prior)||folderIntent(text)
}
function inspectionLines(item){
  return (item.rows||[]).map(r=>[r.detail,r.path,r.reference,r.status].filter(Boolean).join(' · '))
}
function drawInspection(box,item){
  const list=actElement(box,'div','localRows')
  for(const r of item.rows){
    const wrap=actElement(list,'div','localEntry')
    if(r.detail)actElement(wrap,'b','',r.detail)
    const b=actElement(wrap,'button','dirPath')
    b.type='button'
    b.append(lucide.createElement(lucide.icons[r.file?'File':'Folder']))
    actElement(b,'span','grow',r.label||r.path)
    const listDir=!r.file&&(item.choose||item.action==='list')
    b.title=(listDir?'列出子目录内容':r.file?'在资源管理器中定位文件':'打开目录')+' · '+r.path
    b.append(lucide.createElement(lucide.icons[listDir?'ChevronRight':'ArrowUpRight']))
    b.onclick=async()=>{
      try{
        if(listDir){
          if(!ready||running||pendingEdit||switchingChat||window.uploading||queuedAssets.length||$('input').value.trim())return toast('请先完成当前输入或任务')
          await submit('/ls "'+r.path+'"')
        }else if(r.file)toast(await call('openDocument',{path:r.path,reveal:true}))
        else await call('revealDirectory',{path:r.path})
      }catch(e){failed(e)}
    }
    if(r.reference){
      const ref=actElement(wrap,r.target?'button':'div','localReference','引用 → '+r.reference+' · '+r.status)
      if(r.target)ref.onclick=()=>call('openDocument',{path:r.target,reveal:true}).then(toast).catch(failed)
    }
  }
}
if(typeof module!=='undefined')module.exports={folderIntent,inspectionIntent}
function drawFolder(host,item){
  const box=document.createElement('section')
  box.className='dirResult'
  host.append(box)
  const head=actElement(box,'div','dirHead')
  head.append(lucide.createElement(lucide.icons.FolderOpen))
  actElement(head,'b','',item.message)
  box.classList.add('msg')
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
  if(item.rows?.length)drawInspection(box,item)
  if(item.hint)actElement(box,'div','dirHint',item.hint)
  if(item.turn||item.at)messageActions(box,item,[item.message,...(item.paths||[]),...inspectionLines(item),item.hint].filter(Boolean).join('\n'))
  return box
}
async function runFolder(prompt,request,turn){
  delete session.draftOnly
  autoTitle(session,prompt)
  current={local:true,hiddenTurn:true,turn:turn||crypto.randomUUID(),provider:'offline',at:Date.now()}
  if(!turn){add('user',prompt);clearSentDraft()}
  setBusy(true)
  $('stop').hidden=true
  $('route').textContent='本机文件搜索 · 不调用模型'
  const loading=drawFolder($('messages'),{message:'正在本机查找「'+request.query+'」…'})
  $('feed').scrollTop=$('feed').scrollHeight
  const item={kind:'folder',query:request.query,action:request.action,file:!!request.file,at:Date.now(),hiddenTurn:true,turn:current.turn,paths:[],message:'',text:''}
  let status='local'
  try{
    if(request.action){
      const data=await call('inspectLocal',{request,workspace})
      Object.assign(item,data)
      return
    }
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
    if(item.rows)item.text=[item.message,...inspectionLines(item),item.hint].filter(Boolean).join('\n').slice(0,1500)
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
