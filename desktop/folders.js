'use strict'
// Direct user messages only. Tool results and assistant text never trigger OS actions.
function folderIntent(text){
  if(!text||/[\r\n]/.test(text))return null
  const m=text.trim().match(/^(?:(?:请|麻烦|帮我|帮忙|给我|你|能否|能不能|直接|在(?:文件)?资源管理器(?:中|里)?|一下)\s*)*(打开|查找|找|搜索|定位到|搜|\/open|\/finddir)(?:一下|下)?\s*(.+?)\s*(?:好吗|可以吗|吧)?[。！!？?]*$/i)
  if(!m)return null
  let target=m[2].trim()
  if(/(?:并(?:且)?|再|随后|接着|[，,])\s*(?:编辑|复制|移动|粘贴|保存|运行|执行|下载|上传)/.test(target))return null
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
// Separate the requested operation from its scope. Existence checks never open a file.
function scopedLookup(subject,drive,previous,wasFile){
  if(/^(?:解释|分析|总结|介绍|讨论|描述|编写|实现|设计|修改|比较|生成|开发|测试|修复|优化|写|用代码)/.test(subject))return null
  const base=subject.replace(/^(?:那么|那|再|也)\s*/,'').replace(/(?:有没有啊|有没有呢)$/,'有没有')
    .replace(/(?:吗|嘛|么|吧|啊|呀|呢|的呀|的啊|来着|没|没有了)+$/,'').trim()
  const open=/^(?:打开|\/open\s)/i.test(base)&&!/(?:有没|是否|看看|查找|存在)/.test(base)
  const check=/(?:有没有|是否有|是否存在|有无|存在|找得到|找不到|能不能找到)|^有\s*|[吗嘛呢？?]$/.test(subject)
  const verb=/^(?:看一看|看看|看一下|看下|确认|查看|检查|查找|查询|找找|找|搜索|搜搜|搜|查查|查|定位|打开|\/open\s)(?:一下|一找|一搜|下)?\s*/i
  const driveSpec=/(?:在|到|去)?\s*[a-z]\s*盘(?:上|里|中|下)?(?:面)?的?\s*/i
  let name=base.replace(driveSpec,'').trim()
  if(drive&&previous&&/^(?:再看看|看看|换成|呢)$/.test(name))
    return {action:'find',drive,query:previous,file:!!wasFile,open:false}
  const leading=verb.test(name)
  name=name.replace(verb,'').replace(verb,'')
  const existence=/^(?:是否)?(?:有没有|有无|有|存在|还有|能找到|找得到|是不是有)\s*/
  if(!drive&&!leading&&!existence.test(name)&&!/(?:有没有|存在|有吗|在不在|找得到)(?:吗|呢)?$/.test(name))return null
  if(!drive&&(!check&&!/^(?:看看|看一下|看下|查看|检查|确认)/.test(subject)||open))return null
  if(!leading&&!existence.test(name)&&!check&&!/在\s*[a-z]\s*盘/i.test(base))return null
  name=name.replace(existence,'').replace(/\s*(?:是否存在|有没有|是否有|存在|有吗|还有|在不在|在|能找到|找得到)$/,'').trim()
  if(/^(?:哪些|什么|啥|所有|全部|几个|多少)|[，,。！？]|(?:并且|接着|顺便|运行|代码|脚本|帮我|打开|解释|分析|总结|实现|开发|创建|复制|移动|下载|安装|删除|修复|能否|怎么|路径是)/.test(name))return null
  if(/(?:里的|下面的|下的|中的|内的|所有|全部|哪些|什么|子)(?:文件|目录|文件夹)$/.test(name))return null
  const folder=/(?:目录|文件夹)$/.test(name)
  const explicit=/(?:目录|文件夹|文件)$/.test(name)
  let query=name.replace(/(?:这个|那个|该)?(?:目录|文件夹|文件)$/,'').trim().replace(/^[“"'「【]|[”"'」】]$/g,'').trim()
  if(previous&&/^(?:这|那|它|这个|那个|刚才的|同名)$/.test(query))
    return {action:'find',drive,query:previous,file:!!wasFile,open:false}
  if(!query||/[*?"<>|:\\/]|^(?:当前|这个|那个|工作区|项目|本地|这里|该|这|根)$/.test(query))return null
  const file=!folder&&(/\.[a-z0-9]{1,12}$/i.test(query)||/文件$/.test(name))
  if(!file&&!explicit&&!(drive&&leading&&/找|搜|定位/.test(base)))return null
  if(!drive&&!file&&!check)return null
  return {action:'find',drive,query,file,open}
}
// Reason questions about concrete assets are local diagnostics. Keep conceptual
// questions, code requests, negative instructions and write operations out of this path.
function unsafeLookup(input){
  return typeof input!=='string'||input.length>600||/[\r\n;&|<>]|https?:|删除|重命名|写入|修改|替换|并打开|然后|执行脚本|怎么用|编写|示例代码|实现一个|不要|不用工具|别查|禁止|不许|别打开|不要读取|别读|不允许/i.test(input)
}
const lookupLeaf=p=>String(p||'').split(/[\\/]/).pop().toLowerCase()
const obsScene=p=>/[\\/]obs-studio[\\/]basic[\\/]scenes[\\/][^\\/]+\.json$/i.test(p||'')
const scopeKey=s=>String(s||'').toLowerCase().replace(/[\s_-]/g,'').replace(/^obsstudio$/,'obs').replace(/^visualstudiocode$/,'vscode')
const lookupScope=m=>m?.scope||(m?.action==='obs'||m?.rows?.some(r=>obsScene(r.path))?'OBS':'')
function referenceLookup(text,items){
  if(text.startsWith('/'))return null
  const missing=/缺失|缺少|不见|找不到|丢失|丢了|失效|无法加载|加载不了|加载失败|显示不出|不显示|不存在|没了|打不开|缺了|缺文件|找不着|无法显示|读不到|不出来|没显示|无法读取|无法打开|离线|失联|无法载入|载入失败|路径错误|文件损坏/.test(text)
  const why=/为什么|为何|为啥|原因|怎么回事|怎么会|咋回事|怎么了|怎么解决|怎么修复|如何解决|怎么找回|导致/.test(text)
  const config=/配置|场景|设置|引用|用的|用了|使用的|指向/.test(text)
  const last=items.findLast(m=>m.kind==='folder'&&!m.old&&!m.excluded)
  if(last?.scope&&last.action==='clarify'&&items.filter(m=>!m.old&&!m.excluded&&['user','bot','folder','error'].includes(m.kind)).at(-1)===last){
    const answer=text.match(/^(?:是|就是|文件名是)?\s*(?:["“「]([^"”」\\/:]+\.[a-z0-9]{1,12})["”」]|([\p{L}\d_.-]+\.[a-z0-9]{1,12}))$/iu)
    if(answer)return {action:'refs',scope:last.scope,query:answer[1]||answer[2],explain:true}
  }
  const prior=last?.query||last?.paths?.[0]||items.find(m=>last?.turn&&m.turn===last.turn&&m.kind==='user')?.text?.match(/([\w.-]+\.[a-z0-9]{1,12})/i)?.[1]
  const previous=prior&&prior!=='场景素材'&&(last.file||['obs','refs'].includes(last.action)||/\.\w+$/.test(prior))?prior.split(/[\\/]/).pop():''
  // A pronoun may refer to the last local result. Never take a scope from model output.
  const follow=lookupScope(last)&&!items.slice(items.lastIndexOf(last)+1).some(m=>m.kind==='bot'&&!m.old&&!m.excluded)&&/^(?:那|这个|它|为啥|为什么|怎么|还是|所以|刚才|上面|哪个|换成|再查)/.test(text)&&
    !/项目|工作区|依赖|编译|构建|仓库|脚本|代码/.test(text)&&
    (/^(?:那|这个|它|所以)?(?:是)?(?:为什么|为啥|怎么回事|是什么原因)$/.test(text)||/这个文件|这张|同名|它|引用|换成|再查|素材/.test(text))
  const subject=text.replace(/^(?:(?:请|你|麻烦|帮我|帮忙|给我|能否|能不能|直接|我想|可以|现在|重新|核对|再|为什么|为何|为啥|在|那|打开|检查|看看|查看|看下|看一下|查一下|查找|查查|查下|找一下|列出|定位|搜索|确认|一下|我的|我用的)\s*)+/,'')
  const path=text.match(/["“]([a-z]:[\\/][^"”]+)["”]|([a-z]:[\\/][^，,。]*?)(?=下的|里的|中的|目录|文件夹|[，,\s])/i)
  const app=subject.match(/^["“「]([^"”」]{2,45})["”」]|^(visual studio code|vs code|[a-z][\w+-]{1,45})(?![\w.-])|^([\u4e00-\u9fff]{2,10}?)(?=\s*(?:里|中|内|下)?的?(?:配置|设置|引用|加载|找不到|丢失|缺失|无法加载|无法载入|失联|载入失败))/i)
  let scope=config&&(path?.[1]||path?.[2]||(/(?:项目|工作区|当前目录)/.test(subject)?'.':''))
  if(!scope&&app)scope=app[1]||app[2]||app[3]
  if(typeof scope==='string'&&!path&&/\.[a-z0-9]{1,10}$/i.test(scope))scope=''
  if(/^(?:现在|这个|当前|文件|系统|项目|目录|工作区|图片|软件|哪个|应用|本机|本地|路径|上面|那个|怎么|这张|刚才|文件夹|这里|如何|配置|无法|我的|why|the)$/i.test(scope||''))scope=''
  if(!scope&&follow)scope=lookupScope(last)
  if(!scope)return null
  if(!missing&&!why&&!config&&!follow&&!/场景|素材|图片源|图像源|哪张/.test(text))return null
  if(!missing&&!why&&!follow&&!/看看|查|找|引用|谁|哪|用的|用了|位置|目录|路径|指向|确认|有没有|打开|设置|素材|图片源|列出|定位|搜|这个|那个|刚才/.test(text))return null
  const obs=scopeKey(scope)==='obs'
  if(obs)scope='OBS'
  if(scopeKey(scope)==='vscode')scope='VSCode'
  const body=app?subject.slice(app[0].length):subject
  const quoted=body.match(/["“「]([^"”」\\/:]+?\.[a-z0-9]{1,12})["”」]/i)?.[1]
  const leaf=body.split(/[\s，,。？?!:：\\/「“"']|(?:缺失|丢失|找不到|引用|加载不了|加载|使用|读取|缺少|指向|目录|配置|设置|文件|里的|中的|的|这张|图片|纹理|素材|哪个|这个|路径)[了的]?/).map(x=>x.match(/^([\p{L}\d_.-]+\.[a-z0-9]{1,12})(?![\w.-])/iu)?.[1]).filter(Boolean).at(-1)
  const explicit=quoted||leaf
  const ref=previous&&(/这个|那个|刚才|上面|这张|那张|它|该文件|哪个|哪张/.test(text)||follow)
  const query=explicit||(ref?previous:'')
  const drive=text.match(/([a-z])\s*盘/i)?.[1]?.toUpperCase()||
    (last?.action==='find'&&!last.approx&&lookupLeaf(previous)===lookupLeaf(query)?last.drive||last.message?.match(/^([a-z]) 盘找到/i)?.[1]:undefined)
  const diagnostic=missing||why||follow
  if(!diagnostic&&(config||obs&&/图片源|哪张|素材|图像源/.test(text))&&query&&(!/^打开/.test(text)||/查看|看看|检查|引用/.test(text)))return {action:'refs',scope,query}
  if(!diagnostic&&!query&&/配置(?:文件|目录|路径)?\s*(?:在哪|位置|路径|放在|目录)|(?:列出|查看|找|搜索|定位).*配置(?:文件|目录)?$/.test(text))return {action:'configs',scope,query:scope}
  if(!diagnostic&&obs&&!query&&/这个|那个|哪个|哪张|刚才|素材|图片源|图像源|logo/i.test(text))return {action:'obs',scope,query:/logo/i.test(text)?'logo':'场景素材'}
  if(!diagnostic&&!/设置|场景.*(?:素材|图片|来源)/.test(text))return null
  if(why&&!missing&&!follow&&!config&&!/素材|图片|路径/.test(text))return null
  if(obs){
    const media=/素材|图片|图像|图标|标志|媒体源|文件源|来源|场景|贴图|水印|视频源|logo/i.test(text)
    if((why||missing)&&!media&&!query&&!/缺失|缺少|丢失|缺文件/.test(text))return null
    if(why&&!query&&!/logo/i.test(text))return null
    return {action:'obs',scope,query:query||(/logo/i.test(text)?'logo':'场景素材'),missing:missing&&!why,explain:why,drive}
  }
  if(!query){
    if(config&&/缺失|丢失|找不到/.test(text))return {action:'clarify',scope,query:'文件名'}
    return null
  }
  if(!config&&!missing&&!follow||!/\.[a-z0-9]{1,12}$/i.test(query))return null
  return {action:'refs',scope,query,explain:true,drive}
}
function inspectionIntent(input,items=[]){
  if(unsafeLookup(input))return null
  const text=input.trim().replace(/[。！!？?]+$/,'')
  if(!text.startsWith('/')&&/脚本|代码|教程|原理|写个|实现|开发|安装|重装|运行命令|改成|改为|移动|复制到|(?<!怎么|如何)修复|帮我恢复|自动修复|生成|创建|批量|^启动|一般来说|举例|假设|假如|如何防止|讲讲|教程|写一|写个|帮我写|写段|如何实现/.test(text)&&/缺失|丢失|找不到|加载|配置|设置|引用|\bobs\b|\.[a-z0-9]{1,12}/i.test(text))return null
  // A request for history must never trigger a new read.
  const historyOnly=/^(?:请|帮我|你)?(?:只看|查看|回顾|看看|只用|仅用)?(?:上次|上回|之前|刚才|历史|已有)(?:的)?(?:检查|查询|查找|核对)?(?:结果|记录|查到了什么|查到什么了|查到的是什么)$/.test(text)
  // Resolve terse refresh requests only against the most recent local result.
  if(historyOnly||/^(?:(?:请|你|帮我|麻烦|那|现在)\s*)*(?:现在呢|刷新|(?:重新|再|重)\s*(?:检查|核对|查|看看|看|试试|试))(?:一下|一遍|一次|下)?(?:呢|吧)?$/.test(text)){
    const last=items.findLast(m=>!m.excluded&&!m.old&&['bot','folder','error'].includes(m.kind))
    if(last?.kind==='folder'&&['refs','obs','configs'].includes(last.action)&&lookupScope(last)&&last.query)
      return historyOnly?{action:last.action,scope:lookupScope(last),query:last.query,savedOnly:true,historyOnly:true}:
        {action:last.action,scope:lookupScope(last),query:last.query,drive:last.drive,explain:last.action!=='configs',missing:last.missing}
  }
  const diagnostic=referenceLookup(text,items)
  if(diagnostic)return diagnostic
  if(/为什么|怎么用|如何|为何|为啥/.test(text))return null
  const strip=s=>s.trim().replace(/^[“"'「【]|[”"'」】]$/g,'').trim()
  if(/^\/ls$/i.test(text))return {action:'list',query:'.'}
  const list=text.match(/^\/(?:ls|files)\s+(.+)$/i)
  if(list&&(/^\/ls\s/i.test(text)||/^[a-z]:[\\/]/i.test(strip(list[1]))))return {action:'list',query:strip(list[1])}
  if(/^\/(?!refs?\s)/i.test(text))return null
  const last=items.findLast(m=>m.kind==='folder'&&!m.excluded&&!m.old)
  const previous=last?.query||items.find(m=>last?.turn&&m.turn===last.turn&&m.kind==='user')?.text?.match(/([\w.-]+\.[a-z0-9]{1,12})/i)?.[1]
  const basename=s=>s?.split(/[\\/]/).at(-1)
  const subject=text.replace(/^(?:(?:请|你|麻烦|帮我|帮忙|给我|能否|能不能|帮我把|直接|我想|可以|能|再)\s*)+/,'')
  const refs=subject.match(/^\/refs?\s+(?:"([^"]+)"|(\S+))\s+(.+)$/i)
  if(refs)return {action:'refs',scope:refs[1]||refs[2],query:strip(refs[3])}
  const drive=subject.match(/([a-z])\s*盘/i)?.[1]?.toUpperCase()
  const prevName=basename(previous||last?.paths?.[0])
  const prevFile=!!(last?.file||last?.action==='refs'||/\.[a-z0-9]{1,12}$/i.test(prevName||''))
  const incomplete=drive&&/^(?:那|那么|看看|看一下|看下|查查|查一下)?\s*[a-z]\s*盘(?:上|里|中)?\s*(?:呢|有没有|有吗|有没|有没有这个|有这个吗)$/i.test(subject)
  if(incomplete)return prevName&&last?.action!=='list'&&last?.action!=='configs'&&prevName!=='场景素材'?{action:'find',drive,query:prevName,file:prevFile,open:false}:{action:'clarify',drive,query:'文件名'}
  const lookup=scopedLookup(subject,drive,prevName,prevFile)
  if(lookup)return lookup
  if(/^(?:打开|启动|运行|编程|解释|分析|总结|介绍|讨论|描述)/.test(subject))return null
  const cleaned=subject.replace(/^(?:在\s*)?[a-z]\s*盘(?:上|里|中|下)?的?\s*/i,'')
    .replace(/(?:在\s*)?[a-z]\s*盘(?:上|里|中|下)?的?\s*/i,'').trim()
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
function deniedRead(row){
  const e=row.evidence||{}
  return e.status==='DENIED'||e.problem==='denied'||/permission check failed|user denied permission|permission_denied|用户拒绝|拒绝了工具调用/i.test(e.failure||row.detail||'')||
    /^(read_file|readfile)$/i.test(e.tool)&&(e.problem==='permission'||/permission denied|拒绝访问|EACCES|EPERM/i.test(e.failure))
}
function deniedLookup(log){
  return log?.kind==='activity'&&log.rows?.some(r=>deniedRead(r)||['denied','permission'].includes(r.evidence?.diagnostic?.code)||r.evidence?.problem==='permission')
}
// After a denial this is a strictly in-memory explanation. Do not turn the
// transcript into new file reads, clickable targets, shell commands or model input.
function savedDiagnosis(request,items){
  const query=request.query.toLowerCase()
  const same=m=>scopeKey(lookupScope(m))===scopeKey(request.scope)
  const matches=p=>query==='场景素材'||lookupLeaf(p)===query||!query.includes('.')&&lookupLeaf(p).split('.')[0]===query
  const prior=items.filter(m=>m.kind==='folder'&&!m.excluded&&!m.old&&!m.savedOnly)
  if(request.historyOnly){
    const record=prior.findLast(m=>same(m)&&m.action===request.action&&m.query===request.query)
    const lines=record?[record.at&&'记录时间 · '+new Date(record.at).toLocaleString('zh-CN'),record.message,...inspectionLines(record).slice(0,5),record.hint]:['没有可用的历史核查结果。']
    return {message:request.scope+' · 历史结果，未重新检查',hint:lines.filter(Boolean).join('\n'),rows:[],savedOnly:true,historyOnly:true}
  }
  const known=prior.findLast(m=>['refs','obs'].includes(m.action)&&same(m)&&m.rows?.some(r=>matches(r.reference)&&r.reference))
  const refs=known?.rows.filter(r=>r.reference&&matches(r.reference))||[]
  const lines=['之前的执行端拒绝了读取，但未记录完整路径。为避免重复访问，本次只整理历史信息。']
  if(known?.at)lines.push('引用记录时间 · '+new Date(known.at).toLocaleString('zh-CN'))
  for(const r of refs.slice(0,5))lines.push([r.detail,r.reference,r.status].filter(Boolean).join(' · '))
  const names=new Set(refs.map(r=>lookupLeaf(r.reference)))
  const hits=prior.findLast(m=>m.file&&(!m.action||m.action==='find')&&!m.approx&&names.has(lookupLeaf(m.query)))
  const paths=[...(hits?.paths||[]),...(hits?.rows||[]).map(r=>r.path)].filter(p=>names.has(lookupLeaf(p)))
  if(paths.length)lines.push('上次查到 '+paths.length+' 个同名候选，不能仅凭文件名确认原素材。')
  if(refs.some(r=>r.status?.includes('不可访问')))lines.push('当时无法区分原文件缺失和访问受限，不能断定文件已被删除。')
  if(refs.length)lines.push('其他目录的同名文件不一定是原文件。请核对配置中的引用路径。')
  else lines.push('缺少可核对的引用记录，无法确定原因。可提供来源属性截图或已脱敏的配置路径。')
  return {message:request.scope+' · 无法确认被拒绝的路径',hint:lines.join('\n'),rows:[],savedOnly:true,allowPick:true}
}
// Only original tool events grant evidence of a refusal. A displayed diagnosis
// is never itself a permission decision. Paths are exclusions, never read targets.
function deniedPath(e){
  const fields=e.fields||{}
  const raw=fields['文件路径']||fields['绝对路径']||fields['路径']||fields['目标文件']||
    e.failure?.match(/permission check failed for read_file\s+"([^"]+)"|user denied permission for read_file\(([^)\r\n]+)\)/i)?.slice(1).find(Boolean)||fields['文件名']
  if(typeof raw!=='string'||!/^(?:[a-z]:[\\/]|\/(?!\/))/i.test(raw)||/[\x00-\x1f*?"<>|…]|隐藏|省略|\.\.\./.test(raw))return
  return raw.replace(/[\\/]+/g,'/')
}
function guardInspection(request,items){
  if(request.historyOnly||!['obs','refs'].includes(request.action))return request
  const key=scopeKey(request.scope),blocked=new Set()
  let unknown=false
  for(const log of items){
    if(log.kind!=='activity'||!log.rows?.length)continue
    let unresolved=false,events=0,reported=0
    for(const r of log.rows){
      const e=r.evidence||{}
      if(e.diagnostic){
        if(e.diagnostic.code==='denied')reported=Math.max(reported,Number(e.diagnostic.facts?.['工具拒绝访问'])||1)
        if(!e.tool)continue
      }
      if(!deniedRead(r))continue
      events++
      if(/^(?:write_file|edit_file|replace_file|apply_patch|delete_file)$/i.test(e.tool))continue
      const path=deniedPath(e)
      if(path)blocked.add(path)
      else unresolved=true
    }
    if(!unresolved&&reported<=events)continue
    const user=items.find(u=>u.kind==='user'&&u.turn===log.turn)
    const original=user&&inspectionIntent(user.text||'',items.slice(0,items.indexOf(user)))
    if(scopeKey(original?.scope)===key||!original?.scope&&scopeKey(user?.text).includes(key)||
      log.rows.some(r=>scopeKey(r.evidence?.failure||r.detail).includes(key)))unknown=true
  }
  return {...request,...(blocked.size?{excludedPaths:[...blocked]}:{}),...(unknown?{savedOnly:true}:{})}
}
// Resolve requests only from the user's words and the last local inspection.
// A match creates a read-only preview. It never authorizes a write.
function configIntent(input,items=[]){
  if(typeof input!=='string'||input.length>600||/^\s*\/|[\r\n;&|<>]|https?:|脚本|代码|编写|开发|实现|测试用例|重构|教程|如何|怎么|为什么|假如|假设|举例|批量|然后|并且|顺便|所有|全部|不要|不用|不许|不想(?:再)?(?:去掉|删|改|换|移除)|不(?:想|该|必|再|需要)?[^，。]{0,15}(?:删掉|删除|去掉|移除|清空|替换|改为|换成)|禁止|先不|别(?:再)?(?:删|改|移|去|换)|不允许|(?<!能)不能|只读|不要读取|别读|别查|删除文件|删掉文件|删除原|删掉原|卸载/.test(input.replace(/能不能/g,'')))return null
  const text=input.trim().replace(/[？?!！。]+$/,'')
  const verb=text.match(/去掉|移除|删掉|取消关联|清空|解除|删除|替换|换成|改为|改成|重新指定|重新关联|重连/)
  if(!verb)return null
  const mode=/换|改|重新|重连/.test(verb[0])?'replace':'clear'
  const last=items.findLast(m=>!m.old&&!m.excluded&&['folder','bot','error'].includes(m.kind))
  const prior=last?.kind==='folder'&&['obs','refs'].includes(last.action)?last:null
  const pointing=/这个|那个|这条|这项|这张|刚才|上面|它|该项|这处/.test(text)
  const explicit=/引用|关联|配置|素材源|图像源|图片源|来源路径|设置里/.test(text)
  if(!explicit&&!(prior&&pointing))return null
  if(/(?:删除|删掉|移除|去掉).{0,6}(?:配置文件|原文件|整个|文件夹)|(?:删除|删掉).*(?:\.png|\.jpg|\.\w{2,8})$/i.test(text)&&!/引用|关联/.test(text))return null
  const subject=text.replace(/^(?:(?:请|能不能|能否|可以|麻烦|帮忙|帮我|给我|你|我想|把|将|从|在|那就|直接|去掉|移除|清空|删掉|删除|替换|取消关联|解除|一下)\s*)+/,'')
  const app=subject.match(/^["「“]([^"」”\\/:.]{2,45})["」”]|^(visual studio code|vs code|obs studio|[a-z][\w+-]{1,45})(?![\w.-])(?=\s|里|中|的|配置|设置)|^([\u4e00-\u9fff]{2,10}?)(?=\s*(?:(?:里|中|内)?的?(?:配置|设置|引用|这个|素材|图片|图像)|(?:里|中|内|的)\s*[\w.-]+\.\w+))/i)
  let scope=app?.slice(1).find(Boolean)
  if(/^(?:这个|那个|上面|刚才|当前|之前|这里|该软件|它|配置|这个文件|这条|这项)$/i.test(scope))scope=''
  const body=mode==='replace'?text.split(/替换为|替换成|换成|改为|改成/)[0]:text
  const tail=body.split(/[\s，,。:：/\\]|(?:配置里|设置里|引用|素材|路径|中的|里的|的|替换|清空|移除|这个|删掉|去掉|把|将)/).find(v=>/^[\p{L}\d_.-]+\.[a-z0-9]{1,12}$/iu.test(v))
  const name=body.match(/["「“]([^"」”\\/:]{1,128}\.[a-z0-9]{1,12})["」”]/i)?.[1]||
    tail||body.match(/([\w.-]+\.[a-z0-9]{1,12})(?![\w.-])/i)?.[1]
  const compatible=prior&&(!scope||scopeKey(scope)===scopeKey(lookupScope(prior)))
  const old=compatible&&prior.query!=='场景素材'?prior.query:''
  if(!scope&&compatible&&(pointing||lookupLeaf(name)===lookupLeaf(old)||/引用|关联/.test(text)))scope=lookupScope(prior)
  if(!scope&&!prior&&!name&&!/引用|关联/.test(text))return null
  if(scopeKey(scope)==='vscode')scope='VSCode'
  const sourceAction=scopeKey(scope)==='obs'?'obs':'refs'
  const stem=subject.match(/(?:这个|那个|的|配置里|引用的)\s*([\w-]{2,64})\s*(?:配置|引用|素材|图像|图片|关联)/i)?.[1]
  if(!name&&!stem&&!pointing&&!/引用|关联|素材源|图片源|图像源/.test(text))return null
  const inherit=old&&(!stem||lookupLeaf(old).split('.')[0]===stem.toLowerCase())&&(pointing||/引用|关联/.test(text))
  const query=name||(inherit?old:'')||(sourceAction==='obs'?stem:'')
  const reason=!scope||!query?'请先用 /refs 应用名 文件名 核对具体引用，再指定要清空或替换的那一项。':
    compatible&&(prior.singleFile||prior.savedOnly||prior.historyOnly||prior.partial)?'上次检查只获准读取一次或范围受限，不能据此修改。请在应用中核对。':''
  // Anchor a follow-up to the previously observed config and value. Never
  // silently retarget a different profile that acquired a matching filename.
  const anchors=compatible&&query&&lookupLeaf(query)===lookupLeaf(old)?
    (prior.rows||[]).filter(r=>!r.candidate&&r.reference).map(({path,reference,digest})=>({path,reference,digest})):[]
  return {action:'configEdit',mode,scope,sourceAction,query:query||'文件引用',reason,anchors}
}
function localIntent(text){
  const row=typeof session==='undefined'?null:session
  const prior=row&&!row.noHistory?(typeof pendingEdit!=='undefined'&&pendingEdit?row.items.slice(0,row.items.findIndex(m=>m.turn===pendingEdit.turn)):row.items):[]
  const edit=configIntent(text,prior)
  if(edit)return edit
  if(unsafeLookup(text))return null
  const request=inspectionIntent(text,prior)
  if(request)return guardInspection(request,row?.items||[])
  return !/[a-z]\s*盘|为什么|如何|为何|为啥/i.test(text)?folderIntent(text):null
}
// Offer an explicit, read-only recovery for old failed turns. Re-evaluate only
// the original user text against the context before that turn, never the model log.
function localRecovery(item){
  const i=session.items.findIndex(m=>m.kind==='user'&&m.turn===item.turn)
  if(i<0||session.items[i].attachments?.length)return
  const prompt=session.items[i].text
  const prior=session.noHistory?[]:session.items.slice(0,i)
  const edit=configIntent(prompt,prior)
  if(edit&&!edit.reason&&!deniedLookup(session.items.find(m=>m.kind==='activity'&&m.turn===item.turn)))return {prompt,request:edit}
  const request=inspectionIntent(prompt,prior)
  if(!request||request.open||!['find','obs','refs','configs','list'].includes(request.action))return
  if(!request.scope&&deniedLookup(session.items.find(m=>m.kind==='activity'&&m.turn===item.turn)))return
  return {prompt,request:guardInspection(request,session.items)}
}
function inspectionLines(item){
  return (item.rows||[]).map(r=>[r.detail,r.path,r.reference,r.status].filter(Boolean).join(' · '))
}
function editGuard(item,items){
  return guardInspection({scope:item.scope,query:item.query,action:item.sourceAction,explain:true,preview:true},items)
}
function previewTargets(result,anchors=[]){
  if(result.partial||result.singleFile||result.savedOnly)return []
  return result.rows.filter(r=>r.proof&&r.reference&&!r.candidate&&(!anchors.length||
    anchors.some(a=>a.path===r.path&&a.reference===r.reference&&(!a.digest||a.digest===r.digest))))
}
async function previewEdit(item,request){
  item.mode=request.mode
  item.sourceAction=request.sourceAction
  item.rows=[]
  item.message='尚未修改配置'
  const check=editGuard(item,session.items)
  if(request.reason||check.savedOnly){
    item.hint=request.reason||'有未能确定范围的访问拒绝，已停止核对。'
    return
  }
  const result=await call('inspectLocal',{request:check,workspace,projects:[]})
  item.rows=previewTargets(result,request.anchors)
  if(!item.rows.length){
    item.hint=[result.message,result.hint,request.anchors?.length&&'上次检查的引用可能已变化，请重新检查。','没有可安全修改的独立文件引用。请核对配置路径、格式和访问权限。'].filter(Boolean).join('\n')
    return
  }
  item.message=request.scope+' · 请选择要'+(request.mode==='clear'?'清空':'替换')+'的引用'
  item.hint='仅预览，尚未写入。请先关闭相关应用。每次只更改一处路径，保留来源和原文件。确认后先备份，再写入并校验。'
}
function configButton(parent,box,item,row){
  const undo=!row
  const b=actElement(parent,'button','failureLink configApply',undo?'恢复修改前的配置…':item.mode==='clear'?'清空此引用…':'选择替换文件…')
  b.type='button'
  b.onclick=async()=>{
    if(!ready||running||pendingEdit||switchingChat||outbox.queued||!session.items.includes(item)||session.projectKey!==projectKey||item.old||item.excluded)return toast('请回到当前有效会话，等待其他任务完成')
    if(readonly||permission==='readonly')return toast('只读模式下不能修改配置')
    const check=editGuard(item,session.items)
    const key=p=>p?.toLowerCase().replaceAll('\\','/')
    if(check.savedOnly||check.excludedPaths?.some(p=>[row?.path,row?.reference,item.changedPath].some(v=>v&&key(p)===key(v))))return toast('访问受限，未修改配置')
    const owner=session
    b.disabled=true
    try{
      const result=await call('editConfigReference',{mode:undo?'undo':item.mode,row,id:item.undoId,permission})
      if(result.cancelled)return toast('已取消，配置未变更')
      Object.assign(item,{message:result.message,hint:result.hint,rows:[],changedPath:result.path,
        undoId:undo&&result.verified?undefined:result.id,text:result.message+'\n'+result.hint})
      persist(owner)
      if(owner===session)box.replaceWith(drawFolder(document.createDocumentFragment(),item))
      toast(result.message)
    }catch(e){failed(e)}
    finally{b.disabled=false}
  }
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
    b.title=(listDir?'列出子目录内容':r.file?(item.open?'打开文件，脚本与应用仅定位':'在资源管理器中定位文件'):'打开目录')+' · '+r.path
    b.append(lucide.createElement(lucide.icons[listDir?'ChevronRight':'ArrowUpRight']))
    b.onclick=async()=>{
      try{
        if(listDir){
          if(!ready||running||pendingEdit||switchingChat||window.uploading||queuedAssets.length||$('input').value.trim())return toast('请先完成当前输入或任务')
          await submit('/ls "'+r.path+'"')
        }else if(r.file)toast(await call('openDocument',{path:r.path,reveal:!item.open}))
        else await call('revealDirectory',{path:r.path})
      }catch(e){failed(e)}
    }
    if(r.candidate){
      const preview=actElement(wrap,'button','localReference','用默认应用查看候选文件')
      preview.onclick=()=>call('openDocument',{path:r.path}).then(toast).catch(failed)
    }
    if(r.reference){
      const ref=actElement(wrap,r.target?'button':'div','localReference','引用 → '+r.reference+' · '+r.status)
      if(item.action==='configEdit'&&r.proof)configButton(wrap,box,item,r)
      if(r.target)ref.onclick=()=>call('openDocument',{path:r.target,reveal:true}).then(toast).catch(failed)
    }
  }
}
if(typeof module!=='undefined')module.exports={previewTargets,configIntent,folderIntent,inspectionIntent,localIntent,savedDiagnosis,deniedLookup,guardInspection}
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
  if(item.action==='configEdit'&&item.undoId)configButton(box,box,item)
  if(item.hint)actElement(box,'div','dirHint',item.hint)
  if((item.allowPick||item.savedOnly&&!item.historyOnly)&&['refs','obs'].includes(item.action)&&lookupScope(item)&&item.query){
    const pick=actElement(box,'button','failureLink','选择配置文件，仅授权本次读取')
    pick.type='button'
    pick.onclick=()=>{
      if(!ready||running||pendingEdit||switchingChat||window.uploading||queuedAssets.length||outbox.queued||$('input').value.trim()||!session.items.includes(item)||session.projectKey!==projectKey)
        return toast('请先完成当前输入或任务')
      const request=guardInspection({scope:lookupScope(item),action:item.action,query:item.query,explain:true},session.items)
      return runFolder('核对 '+request.scope+' 所选配置中的「'+item.query+'」',{...request,pickConfig:true},null)
    }
  }
  if(item.turn||item.at)messageActions(box,item,[item.message,...(item.paths||[]),...inspectionLines(item),item.hint].filter(Boolean).join('\n'))
  return box
}
async function runFolder(prompt,request,turn){
  delete session.draftOnly
  if(!request.pickConfig)autoTitle(session,prompt)
  current={local:true,hiddenTurn:true,turn:turn||crypto.randomUUID(),provider:'offline',at:Date.now()}
  if(!turn&&!request.pickConfig){add('user',prompt);clearSentDraft()}
  setBusy(true)
  $('stop').hidden=true
  $('route').textContent=request.action==='configEdit'?'本机配置预览 · 不调用模型':request.pickConfig?'只读核对所选配置':request.savedOnly?'仅分析已有记录 · 不访问文件':'本机文件搜索 · 不调用模型'
  const loading=drawFolder($('messages'),{message:request.pickConfig?'请选择本次允许读取的配置文件…':request.savedOnly?'正在整理已有记录…':'正在本机查找「'+request.query+'」…'})
  $('feed').scrollTop=$('feed').scrollHeight
  const item={kind:'folder',query:request.query,action:request.action,scope:request.scope,drive:request.drive,missing:request.missing,file:!!request.file,at:Date.now(),hiddenTurn:true,turn:current.turn,paths:[],message:'',text:''}
  let status='local',cancelled=false
  try{
    if(request.action==='configEdit'){await previewEdit(item,request);return}
    if(request.savedOnly&&!request.pickConfig){
      Object.assign(item,savedDiagnosis(request,session.noHistory?[]:session.items))
      return
    }
    if(request.action==='clarify'){
      if(request.scope){
        item.message='要核对「'+request.scope+'」配置里引用的哪个文件？'
        item.hint='请提供文件名和扩展名。也可以输入 /refs "配置目录" "文件名"。'
        delete item.query
        return
      }
      item.message='想在 '+request.drive+' 盘查找哪个文件或目录？'
      item.hint='请带上名称，例如「看看 '+request.drive+' 盘有没有 logo.png」。'
      delete item.query
      return
    }
    if(request.action){
      const data=await call('inspectLocal',{request,workspace,projects:historyRows.map(x=>x.workspace)})
      if(request.pickConfig&&data.cancelled){cancelled=true;return}
      Object.assign(item,data)
      if(request.action==='find'&&request.open){
        item.open=true
        if(data.rows.length===1&&!data.approx&&!data.limited){
          const path=data.rows[0].path
          if(item.file)item.message=await call('openDocument',{path})
          else{await call('revealDirectory',{path});item.message='已在资源管理器打开'}
        }else if(data.rows.length)item.message+='，请选择要打开的'+(item.file?'文件':'目录')
      }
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
    item.message=request.action==='configEdit'?'配置预览失败，未写入':(item.paths.length||item.rows?.length)?'已找到，但打开失败':'本机查找失败'
    item.hint=e.message.replace(/^Error invoking remote method.*?Error: /,'')
  }finally{
    loading.remove()
    if(!cancelled){
      if(request.pickConfig)add('user',prompt)
      item.at=Date.now()
      if(item.rows)item.text=[item.message,...inspectionLines(item),item.hint].filter(Boolean).join('\n').slice(0,1500)
      session.items.push(item)
      if(session.items.length>80)session.items.shift()
      drawFolder($('messages'),item)
      $('feed').scrollTop=$('feed').scrollHeight
      session.stats={...current,status,ms:Date.now()-current.at}
      metrics(session.stats)
      persist()
    }
    setBusy(false)
    focusComposer()
  }
}
