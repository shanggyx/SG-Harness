'use strict'
const fs=require('node:fs/promises'),path=require('node:path')
const {createHash}=require('node:crypto')
const {directory,localFile,findFolders}=require('./folders.cjs')
const blocked=/^(?:\.|node_modules$|cache$|logs?$|crashes$|secrets?$|tokens?$|credentials?$|sessions?$|cookies?$|plugins?$|temp$|vendor$|dist$|auth$|browser$|profiles?$|plugin_config$|webcache|local storage$|session storage$|indexeddb$|user data$)/i
const configFile=n=>/\.(jsonc?|ini|cfg|conf|yaml|yml|toml|xml|properties)$/i.test(n)&&!/(?:^\.|auth|passw|cookie|token|secret|credential|private|streamEncoder|service\.json|keyring)/i.test(n)
const valid=s=>typeof s==='string'&&s.length>0&&s.length<=500&&!/[\x00-\x1f*?"<>|]|^[\\/]{2}|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(s)
const norm=s=>s.toLowerCase().normalize('NFC')
async function entries(dir){
  const result=[]
  const stream=await fs.opendir(dir)
  for await(const item of stream){
    if(item.isSymbolicLink()||(!item.isDirectory()&&!item.isFile()))continue
    result.push(item)
    if(result.length>=4000)break
  }
  return result.sort((a,b)=>Number(b.isDirectory())-Number(a.isDirectory())||a.name.localeCompare(b.name,'zh-CN',{numeric:true}))
}
async function readConfig(file,roots,budget){
  if(!configFile(path.basename(file))||!await localFile(file,roots))return null
  const handle=await fs.open(file,'r')
  try{
    const {size}=await handle.stat()
    if(size>4*1024*1024||size>budget.left)return null
    budget.left-=size
    const data=Buffer.alloc(size)
    let offset=0
    while(offset<size){
      const {bytesRead}=await handle.read(data,offset,size-offset,offset)
      if(!bytesRead)break
      offset+=bytesRead
    }
    budget.digest=createHash('sha256').update(data.subarray(0,offset)).digest('hex')
    return data.subarray(0,offset).toString(data[0]===255&&data[1]===254?'utf16le':'utf8').replace(/^\uFEFF/,'')
  }finally{await handle.close()}
}
async function configRoots(scope,opts){
  const {roots,workspace,appDirs=[]}=opts
  const paths=new Set(),obs=/^obs(?:[- ]?studio)?$/i.test(scope)
  const add=async p=>{
    const real=await directory(p,roots)
    if(real&&norm(real)===norm(path.resolve(p))&&path.parse(real).root!==real)paths.add(real)
  }
  if(scope==='.'||path.isAbsolute(scope)){
    await add(scope==='.'?workspace:scope)
  }else{
    if(!/^[\p{L}\d][\p{L}\d._+ -]{0,49}$/u.test(scope))throw Error('请提供应用名称或配置目录的完整路径')
    const names=obs?['obs-studio']:scope.toLowerCase()==='vscode'?['Code/User','Code - Insiders/User']:[scope]
    for(const base of appDirs.filter(Boolean))for(const name of names)await add(path.join(base,name))
    // Standard installs and portable builds can use different drives.
    const locations=new Set()
    for(const root of roots)for(const base of ['','Software','Software/UserData','Apps','Program Files','Program Files (x86)']){
      for(const name of obs?['OBS','obs-studio','OBS/obs-studio']:names)locations.add(path.join(root,base,name))
    }
    for(const base of locations){
      if(obs){
        await add(path.join(base,'config','obs-studio'))
        if(await directory(path.join(base,'basic','scenes'),roots))await add(base)
      }else await add(base)
    }
    if(!paths.size&&obs){
      const result=await findFolders(scope,{roots,ms:2400})
      if(!result.approx)for(const p of result.paths.slice(0,6)){
        if(obs){
          for(const dir of [p,path.join(p,'obs-studio')])await add(path.join(dir,'config','obs-studio'))
        }else await add(p)
      }
    }
  }
  return {dirs:[...paths],obs}
}
function matches(text,query){
  const target=norm(query)
  const data=norm(text)
  for(let i=data.indexOf(target);i>=0;i=data.indexOf(target,i+target.length)){
    if(!/[\p{L}\d_.-]/u.test(data[i-1]||'')&&!/[\p{L}\d_.-]/u.test(data[i+target.length]||''))return true
  }
  return false
}
function references(text,query,isJSON){
  // Return only literal reference paths and their locations, never a config dump.
  const found=[]
  if(isJSON){
    let data
    try{data=JSON.parse(text)}catch{}
    if(data){
      let remaining=100000
      const visit=(node,field,source,depth)=>{
        if(--remaining<0||found.length>=24||depth>32)return
        if(typeof node==='string'){
          if(!matches(node,query))return
          const target=node.trim()
          const exact=norm(path.win32.basename(target))===norm(query)&&valid(target)&&!target.includes('://')&&!/^[a-z]+:(?![\\/])/i.test(target)
          found.push({field,source,target:exact?target:null})
        }else if(node&&typeof node==='object'){
          for(const [k,v] of Object.entries(node)){
            if(remaining<0||found.length>=24)break
            if(/token|secret|passw|auth|cookie|key|credential/i.test(k))continue
            const label=/^[\w.-]{1,64}$/.test(k)?k:'字段'
            const name=field==='sources'&&typeof v?.name==='string'?v.name.slice(0,80):source
            visit(v,Array.isArray(node)?field+'['+label+']':[field,label].filter(Boolean).join('.'),name,depth+1)
          }
        }
      }
      visit(data,'','',0)
      return found
    }
  }
  const lines=text.split(/\r?\n/)
  for(let i=0;i<lines.length&&found.length<24;i++){
    if(/^\s*(?:#|;|\/\/)/.test(lines[i])||!matches(lines[i],query)||/token|secret|passw|auth|cookie|api_key|credential/i.test(lines[i]))continue
    const line=lines[i]
    const pair=line.match(/^\s*(?:"[\w.-]+"|[\w.-]+)\s*[=:]\s*(.+?)\s*$/)
    let val=pair?.[1]?.replace(/,\s*$/,'')
    if(val?.startsWith('"')){
      const quoted=val.match(/^"(.*?)"\s*(?:[#;].*)?$/)?.[1]
      if(isJSON&&quoted){
        try{val=JSON.parse('"'+quoted+'"')}catch{val=undefined}
      }else val=quoted
    }else if(val)val=val.replace(/\s+[#;].*$/,'').replace(/^'(.*)'$/,'$1')
    found.push({field:'第 '+(i+1)+' 行',target:valid(val)&&norm(path.win32.basename(val))===norm(query)&&!val.includes('://')?val:null})
  }
  return found
}
// Verify the first absent segment without following a junction or testing network paths.
async function missingOnDisk(file,roots){
  const root=roots.find(r=>norm(file).startsWith(norm(r.endsWith(path.sep)?r:r+path.sep)))
  if(!root||!await directory(root,roots))return false
  let cursor=root
  for(const part of path.relative(root,file).split(path.sep)){
    if(part==='..'||!part)return false
    cursor=path.join(cursor,part)
    try{if((await fs.lstat(cursor)).isSymbolicLink())return false}
    catch(e){return e.code==='ENOENT'}
  }
  return false
}
// Only source media fields in OBS scene collections. No browser URLs, tokens or plugin data.
async function sceneMedia(text,request,roots,file,prefix,skip){
  const scene=JSON.parse(text),rows=[]
  const wanted=request.query==='场景素材'?'':norm(request.query)
  const collection=path.basename(file,path.extname(file))
  if(!Array.isArray(scene?.sources))return rows
  for(const src of scene.sources.slice(0,1000)){
    const name=typeof src?.name==='string'?src.name.slice(0,80):'未命名'
    const settings=src?.settings
    const slides=Array.isArray(settings?.files)?settings.files.slice(0,50).map(x=>x?.value):[]
    for(const ref of [settings?.file,settings?.local_file,settings?.image_path,...slides]){
      if(!valid(ref)||ref.slice(2).includes(':')||/^[a-z]+:(?![\\/])|:\/\/|[\r\n]/i.test(ref))continue
      const base=path.win32.basename(ref)
      if(!/\.(?:png|jpe?g|gif|bmp|webp|svg|avif|mov|mp4|mkv|webm|avi|mp3|wav|ogg|flac|m4a)$/i.test(base))continue
      if(wanted&&(wanted.includes('.')?norm(base)!==wanted:!norm(base+' '+name).includes(wanted)))continue
      const absolute=path.isAbsolute(ref)&&(process.platform!=='win32'||/^[a-z]:[\\/]/i.test(ref))
      const reference=absolute?path.normalize(ref):ref
      const row={path:file,file:true,reference,detail:prefix+'场景集「'+collection+'」 · 来源「'+name+'」',label:'定位场景配置 · '+file}
      if(absolute&&skip(reference))row.status='未授权核对引用路径'
      else if(absolute){
        row.target=await localFile(reference,roots)
        if(row.target)row.status='文件存在'
        else{
          row.status='未找到文件或路径不可访问'
          if(await missingOnDisk(reference,roots)){row.missing=true;row.status='原路径缺失'}
        }
      }else row.status='相对路径，未确认文件位置'
      if(!request.missing||!row.target)rows.push(row)
      if(rows.length>=100)return rows
    }
  }
  return rows
}
async function configLookup(request,opts){
  const {scope,query,action}=request
  if(!valid(scope)||!valid(query)||action==='refs'&&(/[\\/:]/.test(query)||!/\.[\w-]{1,15}$/.test(query)))throw Error('请提供配置范围和文件名，例如 /refs OBS logo.png')
  // The renderer supplies exclusions only. A one-shot grant must come from
  // the main process native picker and never enlarges a subsequent scan.
  const selected=request.pickConfig&&opts.selectedFile
  const media=action==='obs'
  if(selected&&(!path.isAbsolute(selected)||!configFile(path.basename(selected))||
    media&&!/\.json$/i.test(selected)||!await localFile(selected,opts.roots)))throw Error('请选择可读取的本机文本配置文件')
  const key=p=>norm(path.resolve(p).replace(/\\/g,'/')).replace(/[. ]+(?=\/|$)/g,'')
  const denied=new Set((request.excludedPaths||[]).map(key))
  const omitted=new Set()
  const skip=p=>{
    if(selected)return true // only parse this file, no probes of referenced paths
    const id=key(p)
    if(!denied.has(id))return false
    omitted.add(id)
    return true
  }
  const {dirs,obs}=selected?{dirs:[path.dirname(selected)],obs:media}:await configRoots(scope,opts)
  if(!dirs.length)return {message:'未找到「'+scope+'」的配置目录',hint:'未读取其他同名目录。可指明配置目录，如 /refs "D:\\Apps\\配置" "'+query+'"',rows:[]}
  const queue=[],seen=new Set(),rows=[]
  for(const base of dirs){
    const dir=media&&!selected?path.join(base,'basic','scenes'):base
    if(!media||norm(await directory(dir,opts.roots)||'')===norm(dir))queue.push({dir,depth:0})
  }
  const budget={left:24*1024*1024}
  let count=0,skipped=0,limited=false
  const deadline=Date.now()+4500
  const active=new Map()
  if(obs&&!selected&&!request.explain&&action!=='configs')for(const dir of dirs){
    if(skip(path.join(dir,'user.ini')))continue
    const text=await readConfig(path.join(dir,'user.ini'),opts.roots,budget).catch(()=>null)
    const name=text?.match(/^SceneCollectionFile\s*=\s*(.+)$/im)?.[1]?.trim()
    if(name)active.set(dir,norm(name.replace(/\.json$/i,'')+'.json'))
  }
  while(queue.length){
    if(Date.now()>deadline||seen.size>=450||count>=650||rows.length>=100){limited=true;break}
    const {dir,depth}=queue.shift()
    if(seen.has(norm(dir)))continue
    seen.add(norm(dir))
    let children
    try{children=selected?[{name:path.basename(selected),isDirectory:()=>false}]:await entries(dir)}catch{skipped++;continue}
    if(children.length===4000)limited=true
    for(const entry of children){
      if(Date.now()>deadline||count>=650||rows.length>=100){limited=true;break}
      const file=path.join(dir,entry.name)
      if(media&&(entry.isDirectory()||!entry.name.toLowerCase().endsWith('.json')))continue
      if(entry.isDirectory()){
        if(blocked.test(entry.name))continue
        if(depth>=7||queue.length>=600){limited=true;continue}
        const real=await directory(file,opts.roots)
        if(real&&norm(real)===norm(file))queue.push({dir:real,depth:depth+1})
        continue
      }
      if(!configFile(entry.name)||obs&&/^(?:global|user)\.ini$/i.test(entry.name))continue
      if(!selected&&action!=='configs'&&skip(file))continue
      const current=obs&&dirs.some(d=>norm(dir)===norm(path.join(d,'basic','scenes'))&&active.get(d)===norm(entry.name))
      const prefix=current?'当前场景集 · ':''
      if(action==='configs'){count++;rows.push({path:file,file:true,detail:prefix+'配置文件'});continue}
      const text=await readConfig(file,opts.roots,budget).catch(()=>null)
      if(text===null){skipped++;continue}
      count++
      if(media){
        try{
          const sources=await sceneMedia(text,request,opts.roots,file,prefix,skip)
          if(rows.length+sources.length>=100)limited=true
          for(const r of sources)r.digest=budget.digest
          rows.push(...sources.slice(0,100-rows.length))
        }
        catch{skipped++}
        continue
      }
      if(!matches(text,query)&&!(/\.json$/i.test(file)&&text.includes('\\u')))continue
      for(const hit of references(text,query,/\.jsonc?$/i.test(file))){
        const detail=prefix+(hit.source?'来源「'+hit.source+'」 · ':'')+hit.field
        const row={path:file,file:true,detail,digest:budget.digest}
        const ref=hit.target
        if(ref&&!ref.slice(2).includes(':')&&!/^[a-z]+:(?![\\/])|\$\{|%[^%]+%/i.test(ref)&&!(process.platform==='win32'&&/^[\\/]/.test(ref))){
          const absolute=path.isAbsolute(ref)
          row.reference=absolute?path.normalize(ref):ref
          if(absolute&&skip(row.reference))row.status='未授权核对引用路径'
          else if(absolute){
            row.target=await localFile(row.reference,opts.roots)
            if(row.target)row.status='文件存在'
            else if(await missingOnDisk(row.reference,opts.roots)){row.missing=true;row.status='原路径缺失'}
            else row.status='路径不可访问或不在检查范围'
          }else row.status='相对路径，需确认应用使用的基准目录'
        }else row.detail+=' · 仅匹配文本，未确认路径'
        rows.push(row)
      }
    }
  }
  rows.sort((a,b)=>Number(b.detail.startsWith('当前场景集'))-Number(a.detail.startsWith('当前场景集')))
  if(selected||omitted.size){
    const result={rows,scanned:seen.size,allowPick:true}
    if(selected){
      result.singleFile=true
      result.message=skipped?'无法解析所选配置':rows.length?'所选配置中找到 '+rows.length+' 处引用':'所选配置中未找到匹配引用'
      result.hint='仅本次读取 '+selected+'。未检查其他配置或引用文件。'
    }else{
      result.message=scope+' · '+(rows.length?'仅显示可读范围内的结果':'读取范围受限，无法确认')
      result.hint='已读取 '+count+' 个配置文件，跳过 '+omitted.size+' 个未授权路径。无法据此判断未检查的部分。'+
        (skipped?'另有 '+skipped+' 项未能读取。':'')+(limited?'已达到检查上限。':'')+
        '\n跳过 · '+[...omitted].slice(0,4).map(p=>path.basename(p)).join('、')+(omitted.size>4?' 等':'')
      result.partial=true
    }
    return result
  }
  if(media||action==='refs'&&request.explain){
    const missing=rows.filter(r=>r.missing)
    const unresolved=rows.filter(r=>!r.target&&!r.missing)
    let message='OBS · '+(request.missing?'核对缺失素材':'场景素材')+' · '+missing.length+' 项缺失'
    if(unresolved.length)message+=' · '+unresolved.length+' 项待确认'
    if(!rows.length)message=count?'已检查的场景中未发现匹配的'+(request.missing?'缺失':'')+'素材':'未找到 OBS 场景集文件'
    const hint=['只读检查 '+count+' 个场景集',skipped&&skipped+' 项未能读取',limited&&'已达到检查上限']
    // A diagnostic must distinguish a missing path, an inaccessible one and
    // a matching name that exists. No negative conclusion on incomplete reads.
    if(!media){
      const label=scope==='.'?'当前项目':scope
      hint[0]='只读检查 '+count+' 个配置文件'
      message=label+' · '+(missing.length?missing.length+' 处引用的原路径已不存在':
        unresolved.length?unresolved.length+' 处引用无法核实':
        rows.length?'引用文件存在，未发现路径缺失':
        !count||limited||skipped?'配置资料不足，无法确定原因':'未找到匹配的配置引用')
      if(!rows.length)hint.push('只检查支持的文本配置。可能使用了其他目录、数据库或二进制项目文件。可用 /refs 指定配置目录。')
      if(missing.length)hint.push('原路径无法加载文件。无法仅凭路径判断文件被移动、改名还是删除。')
      if(unresolved.length)hint.push('相对路径、不可访问的路径和文本匹配均不能证明文件已丢失。')
      if(rows.length&&!unresolved.length&&!missing.length)hint.push('请核对实际启用的配置、文件格式和应用读取权限。')
    }else if(request.explain){
      if(count>1)hint.push('检查范围包含多个场景集，请按场景集名称核对当前使用的来源。')
      if(!rows.length){
        message=!count||skipped||limited?'OBS · 场景资料不足，无法确定原因':'OBS · 未找到匹配的素材引用'
        hint.push('请核对场景集和来源名称。未匹配到引用不能证明文件不存在。')
      }else if(missing.length){
        message='OBS · '+missing.length+' 处来源引用的原路径已不存在'
        hint.push('OBS 按来源中保存的路径加载素材，其他目录的同名文件不会自动关联。无法仅凭路径判断文件被移动、改名还是删除。')
      }else if(unresolved.length){
        message='OBS · 有 '+unresolved.length+' 处引用无法核实'
        hint.push('路径不可访问或为相对路径，不能据此判定素材缺失。')
      }else{
        message='OBS · 引用文件存在，未发现路径缺失'
        hint.push('请核对当前场景、来源可见性和图片格式。仅凭文件存在不能确认画面是否正常。')
      }
    }
    // Search by basename only. Never execute a path read from a configuration.
    const names=new Set(missing.map(r=>path.basename(r.reference)))
    const query=names.size===1?[...names][0]:undefined
    if(!request.preview&&query&&(media||request.drive)&&![...denied].some(p=>path.basename(p)===norm(query))){
      if(request.drive)hint.push('同名候选仅在 '+request.drive+' 盘查找')
      const roots=request.drive?opts.roots.filter(p=>p[0].toUpperCase()===request.drive):opts.roots
      const found=roots.length?await findFolders(query,{...opts,roots,file:true,wide:true}).catch(()=>null):null
      if(!found)hint.push('候选检索不可用，已保留场景核对结果')
      else{
        if(!found.approx&&found.paths.length){
          for(const p of found.paths)rows.push({file:true,path:p,detail:'同名候选 · 尚未确认是原素材',candidate:true})
        }else hint.push('搜索范围内未找到同名文件')
        if(found.limited)hint.push('同名搜索达到上限')
      }
      if(!request.drive)hint.push('可指定磁盘缩小同名搜索范围')
    }
    if(missing.length)hint.push(media?'请在 OBS 对应来源的属性中核对并重新指定素材':request.drive?'同名候选不代表原文件，请核对后再调整引用。':'可继续问“那 E 盘呢”来查找同名文件。')
    return {message,rows,scanned:seen.size,hint:hint.filter(Boolean).join(' · '),...(query?{query,file:true}:{})}
  }
  const message=action==='configs'?'找到 '+rows.length+' 个配置文件':rows.length?'找到 '+rows.length+' 处「'+query+'」配置引用':'已检查的配置中没有找到「'+query+'」'
  return {message,rows,scanned:seen.size,hint:(action==='configs'?'列出 ':'检查了 ')+count+' 个配置文件 · '+dirs.join('、')+(skipped?' · '+skipped+' 项不可读或超出大小限制':'')+(limited?' · 已达到检索上限':'')}
}
async function inspectLocal(request,opts){
  const {query,drive,action,only}=request
  if(request.pickConfig&&(!opts.selectedFile||!['obs','refs'].includes(action)))throw Error('请重新选择配置文件')
  if(request.savedOnly&&!request.pickConfig)throw Error('仅可分析已有记录')
  if(!valid(query))throw Error('请输入有效的本地目录或文件名')
  if(action==='obs')return configLookup({...request,scope:'OBS'},opts)
  if(action==='refs'||action==='configs')return configLookup(request,opts)
  if(!['find','list'].includes(action))throw Error('未知的本机只读操作')
  const roots=drive?opts.roots.filter(p=>p[0].toUpperCase()===drive):opts.roots
  if(!roots.length)throw Error('指定的磁盘不可用或不是本机固定磁盘')
  let result
  if(action==='list'&&!drive&&!path.isAbsolute(query)){
    const real=await directory(path.resolve(opts.workspace,query),roots)
    if(real)result={paths:[real],scanned:0}
  }
  if(!result&&drive&&action==='list'&&!path.isAbsolute(query)&&/[\\/]/.test(query)){
    const real=await directory(path.resolve(roots[0],query),roots)
    if(real)result={paths:[real],scanned:0}
  }
  if(!result)result=await findFolders(query,{...opts,roots,wide:!!drive,file:action==='find'&&request.file===true})
  if(action==='find'||result.paths.length!==1||result.approx){
    const rows=result.paths.map(p=>({path:p,file:!!request.file}))
    const scope=drive?drive+' 盘':'本机'
    const message=!rows.length?scope+'搜索范围内没有找到「'+query+'」':action==='list'?'请选择要列出的目录':
      result.approx?'未找到完全匹配的「'+query+'」，以下为相近名称':scope+'找到 '+rows.length+' 个「'+query+'」'
    const hint=result.limited?'未覆盖全部目录，可指定父目录缩小范围。':drive?'仅搜索指定磁盘，跳过系统、隐藏和依赖目录。':''
    return {message,rows,choose:action==='list',scanned:result.scanned,hint,limited:result.limited,approx:result.approx}
  }
  const dir=await directory(result.paths[0],roots)
  if(!dir)throw Error('目录不可访问')
  const all=await entries(dir),rows=[]
  for(const ent of all){
    if(only==='dirs'&&!ent.isDirectory()||only==='files'&&!ent.isFile())continue
    rows.push({path:path.join(dir,ent.name),file:ent.isFile(),label:ent.name})
    if(rows.length>=200)break
  }
  return {message:dir,rows,hint:(result.limited?'搜索未覆盖全部目录 · ':'')+'本级列出 '+rows.filter(x=>!x.file).length+' 个文件夹、'+rows.filter(x=>x.file).length+' 个文件'+(all.length>=4000||rows.length===200?' · 达到显示上限':'')}
}
module.exports={inspectLocal,configFile}
