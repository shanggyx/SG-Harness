const {app,protocol,safeStorage,BrowserWindow,ipcMain,dialog,shell}=require('electron')
const {spawn}=require('node:child_process')
const path=require('node:path'),fs=require('node:fs'),readline=require('node:readline')
protocol.registerSchemesAsPrivileged([{scheme:'harness-media',privileges:{standard:true,secure:true,stream:true,corsEnabled:true}}])
const smoke=process.argv.includes('--smoke')
// Never pass installer state on to tasks or future installers launched by the app.
for(const key of ['SGH_SETUP','SGH_HASH','SGH_EXE','SGH_TEMP','SGH_RESTART','SGH_RESTART_V2','SGH_WAIT_WINDOW'])delete process.env[key]
const embedded=path.join(__dirname,'..','python','python.exe')
const bundled=app.isPackaged&&fs.existsSync(embedded)
if(app.isPackaged&&!bundled&&fs.existsSync(path.join(__dirname,'..','runtime.sha256'))){
  dialog.showErrorBox('SG Harness · 安装不完整','找不到内置 Python 引擎。请使用完整安装包在原位置修复，无需安装系统 Python。')
  process.exit(1)
}
const root=bundled&&!smoke?__dirname:app.isPackaged?path.resolve(__dirname,'../../../..'):__dirname
// Legacy installations have no marker. Only an explicit portable build opts out of the installer identity.
const portable=app.isPackaged&&fs.existsSync(path.join(process.resourcesPath,'portable.flag'))
const appId=!app.isPackaged?'local.sg.harness.dev':portable?'local.sg.harness.portable':'local.sg.harness'
app.setAppUserModelId(appId)
const interactiveSmoke=smoke&&process.argv.includes('--interactive-smoke')
const storage=require('./lib/storage.cjs')
const locationStore=require('./lib/location.cjs')
let roaming,requirePointer,legacy,pointer
try{
  if(smoke){
    const group=interactiveSmoke&&app.commandLine.getSwitchValue('smoke-run')
    roaming=path.join(app.isPackaged?path.resolve(__dirname,'../../..'):root,'.smoke',
      group&&/^[a-z0-9_-]{1,32}$/i.test(group)?'run-'+group:'')
    fs.mkdirSync(roaming,{recursive:true})
    for(const key of ['appData','userData','sessionData'])app.setPath(key,roaming)
  }else{
    ;({dir:roaming,requirePointer}=locationStore.roamingDirectory(app))
  }
  legacy=path.join(roaming,'Harness')
  pointer=path.join(roaming,'Harness.location.json')
  // Keep the instance lock stable even when the data directory changes.
  if(!smoke){
    fs.mkdirSync(legacy,{recursive:true})
    app.setPath('userData',legacy)
  }
}catch(e){
  if(smoke)console.error(e.message)
  else dialog.showErrorBox('SG Harness · 用户目录不可用','无法打开当前 Windows 用户的应用配置目录。\n'+e.message)
  process.exit(1)
}
// Installed builds ship a pinned interpreter. A developer's stale override
// must not redirect the installed app or its document readers.
const runtimePython=bundled?embedded:process.env.HARNESS_PYTHON||'python'
process.env.LOCALAPPDATA=storage.localData()
let selectedLocation,proposed,scheduled
if(!app.requestSingleInstanceLock())process.exit(0)
let home=smoke?path.join(app.getPath('userData'),'case-'+Date.now()):storage.defaultHome
if(!smoke){
  try{
    selectedLocation=locationStore.resolveLocation(pointer,legacy,home,runtimePython,{
      requirePointer,instanceRoot:app.hasSingleInstanceLock()?app.getPath('userData'):null,
      onLocation:dir=>{home=dir}
    })
    home=selectedLocation.home
    if(!fs.existsSync(pointer))locationStore.save(pointer,home)
    if(selectedLocation.error)dialog.showErrorBox('SG Harness · 存储迁移',selectedLocation.error)
    app.setPath('userData',home)
    app.setPath('sessionData',home)
    app.setAppLogsPath(path.join(home,'logs'))
    for(const [key,sub] of [['crashDumps','Crashpad'],['temp','tmp']]){
      const dir=path.join(home,sub)
      fs.mkdirSync(dir,{recursive:true})
      app.setPath(key,dir)
      if(key==='temp')process.env.TEMP=process.env.TMP=dir
    }
  }catch(e){
    dialog.showErrorBox('SG Harness · 存档不可用','请检查 '+home+' 的空间和访问权限。不会覆盖已有存档。\n'+e.message)
    process.exit(1)
  }
}
let worker,win,n=0,dead=false,busy=0
const alerts=require('./lib/alerts.cjs').alerts(require('electron'),()=>win,smoke)
const pending=new Map()
function fail(err){
  dead=true
  busy=0
  for(const item of pending.values())item.reject(err)
  pending.clear()
  if(win&&!win.isDestroyed())win.webContents.send('update',{event:'fatal',data:{error:err.message}})
}
const secrets=require('./lib/credentials.cjs')
let accounts,library,restoring,closing=false
const clip=require('./lib/clipboard.cjs')
ipcMain.on('captureAttachment',e=>{
  if(smoke||e.senderFrame!==win.webContents.mainFrame||!win.isFocused()||!accounts?.user){e.returnValue=null;return}
  try{e.returnValue=clip.capture()}catch(err){e.returnValue={error:err.message}}
})
app.on('will-quit',()=>clip.clear())
const pictures=new (require('./lib/project-pictures.cjs'))()
const assets=()=>library??=new (require('./lib/assets.cjs').Library)(accounts)
async function serveAsset(op,data){
  const id=data.id
  const store=pictures.items.has(id)&&['assetCopy','assetExport'].includes(op)?await pictures.open(id):assets()
  switch(op){
    case 'assetPaste':return clip.paste(store,data)
    case 'assetCopy':
      if(smoke)return store.get(id).name
      return clip.copy(store,id,win,app.getPath('temp'),data.image===true)
    case 'assetTransfer':return store.transfer(data)
    case 'assetMatch':return store.matches(data)
    case 'assetPause':return store.pause(id)
    case 'assetPaused':return [...store.paused.values()]
    case 'assetBegin':return store.begin(data)
    case 'assetAppend':return store.append(data)
    case 'assetFinish':return store.finish(id)
    case 'assetAbort':return store.abort(id)
    case 'assetList':return store.list()
    case 'assetRemove':return store.remove(id)
    case 'assetExport':{
      const a=store.get(id)
      const res=await dialog.showSaveDialog(win,{defaultPath:a.name,title:'将附件另存为新文件'})
      if(!res.canceled)await store.export(id,res.filePath)
      return !res.canceled
    }
    case 'assetRange':{
      const a=store.get(id),{start,end}=data
      if(!/^(audio|video)\//.test(a.mime)||![start,end].every(Number.isSafeInteger)||
         start<0||end>a.size||start>=end||end-start>1024*1024)throw Error('无效的媒体范围')
      return Buffer.concat([...store.read(a,start,end-1)])
    }
    case 'assetArchive':{
      const a=store.get(id)
      if(a.size>100*1024*1024||!(a.mime==='application/zip'||/\.(zip|docx|xlsx|pptx)$/i.test(a.name)))throw Error('压缩文档无效或超过 100 MB')
      // Parse one archive at a time without storing a decrypted copy or sending the archive to the model.
      const ext=path.extname(a.name).toLowerCase().slice(1)
      const child=spawn(runtimePython,['-B',path.join(__dirname,'attachments.py'),['docx','xlsx','pptx'].includes(ext)?ext:'zip'],
        {cwd:__dirname,windowsHide:true,timeout:60000,env:{...process.env,PYTHONUTF8:'1'},stdio:['pipe','pipe','ignore']})
      const output=[]
      child.stdout.on('data',part=>output.push(part))
      try{
        const finished=new Promise((resolve,reject)=>{
          child.on('error',reject)
          child.on('close',code=>code===0?resolve():reject(Error('文档解析超时或失败')))
        })
        await Promise.all([finished,require('node:stream/promises').pipeline(require('node:stream').Readable.from(store.read(a)),child.stdin)])
        const result=JSON.parse(Buffer.concat(output).toString('utf8'))
        if(result.error)throw Error(result.error)
        return result
      }catch(e){child.kill();throw Error(a.name+' · '+e.message)}
    }
    case 'assetPdf':{
      const a=store.get(id)
      if(!/\.pdf$/i.test(a.name)||a.size>100*1024*1024)throw Error('PDF 单文件上限 100 MB')
      return Buffer.concat([...store.read(a)])
    }
    default:throw Error('未知附件操作')
  }
}
const historyStore=require('./lib/history-queue.cjs').historyQueue()
const textSession=new (require('./lib/assist/session.cjs').TextSession)()
const diskAnalysis=require('./lib/disk-analysis.cjs').createDiskAnalysis({dialog,window:()=>win})
function stop(){
  diskAnalysis.stop()
  textSession.stop()
  if(busy)throw Error('请等待任务结束后再切换账户')
  alerts.clear()
  clip.clear()
  pictures.items.clear()
  library?.close();library=null;proposed=null
  const prev=worker
  worker=null
  prev?.stdin.end()
  for(const item of pending.values())item.reject(Error('已退出账户'))
  pending.clear()
}
function boot(){
  dead=false
  const folder=accounts.user.id==='owner'?home:path.join(home,'profiles',accounts.user.id)
  fs.mkdirSync(folder,{recursive:true})
  const python=runtimePython
  const configDir=bundled?locationStore.configDirectory(folder):root
  worker=spawn(python,['-B','-u',path.join(__dirname,'desk.py'),folder],{
    cwd:__dirname,windowsHide:true,env:{...process.env,...(bundled?{SG_HARNESS_PACKAGED:'1',TIKTOKEN_CACHE_DIR:path.join(path.dirname(embedded),'encodings')}:{}),PYTHONUTF8:'1',HARNESS_CONFIG_DIR:configDir,...(smoke?{}:{TEMP:app.getPath('temp'),TMP:app.getPath('temp')})}
  })
  const proc=worker
  const saved=secrets.router(accounts)
  if(saved.length)proc.stdin.write(JSON.stringify({id:0,op:'restoreKeys',data:{saved}})+'\n')
  const report=e=>{if(worker===proc)fail(e)}
  worker.stderr.on('data',b=>{if(smoke)process.stderr.write(b)})
  worker.on('error',report)
  worker.on('exit',()=>report(Error(bundled?'内置引擎已退出。请检查安装文件是否完整，必要时使用完整安装包修复。':'Python 服务已退出，请检查 HARNESS_PYTHON 和 requirements.txt 并重新启动')))
  worker.stdin.on('error',report)
  readline.createInterface({input:worker.stdout}).on('line',line=>{
    if(worker!==proc)return
    let msg
    try{msg=JSON.parse(line)}catch{return}
    if(msg.event){
      if(msg.event==='done')busy=Math.max(0,busy-1)
      if(win&&!win.isDestroyed())win.webContents.send('update',msg)
      return
    }
    const h=pending.get(msg.id)
    if(h){
      pending.delete(msg.id)
      if(msg.error)h.reject(Error(msg.error))
      else h.resolve(msg.result)
    }
  })
}
ipcMain.handle('desk',async(e,op,data,generation)=>{
  if(e.senderFrame!==win.webContents.mainFrame)throw Error('Invalid frame')
  if(restoring)await restoring
  if(generation===accounts.generation&&historyStore.busy&&
      ['register','login','switchAccount','logout','updateProfile','resetPassword','setRemember','forgetPassword','recoveryCode','setFingerprint','removeFingerprint','useSaved','fingerprintLogin','moveStorage','installUpdate'].includes(op)){
    await historyStore.drain()
  }
  if(['register','switchAccount','logout','updateProfile'].includes(op)){
    if(generation===accounts.generation)textSession.stop()
    // Let pending reads and history writes finish. Never switch an executing task.
    for(let t=0;accounts.active&&!busy&&t<120;t++)await new Promise(r=>setTimeout(r,50))
    if(busy)throw Error('请等待任务结束')
  }
  const result=await accounts.dispatch(op,data,generation,serve,stop)
  if(op==='open'||op==='files')pictures.refresh(result)
  if(op==='session')result.smoke=smoke&&!process.argv.includes('--quota-check')
  return result
})
const updates=require('./lib/update.cjs')
const currentVersion=require('./package.json').version
let offer,checking,upgradeAbort,upgrading=false
const fetchUpdate=(...args)=>{
  const {net}=require('electron')
  if(!net.isOnline())throw Error('当前离线，请联网后重试')
  return net.fetch(...args)
}
async function checkForUpdates(){
  if(smoke)return null
  if(!checking)checking=updates.online(fetchUpdate,currentVersion).then(r=>offer=r).finally(()=>{checking=null})
  const candidate=await checking
  if(!candidate)return null
  const selected=await updates.choose(candidate,process.resourcesPath)
  return {version:selected.version,bytes:selected.bytes,incremental:!!selected.incremental,fullBytes:candidate.full?.bytes}
}
async function installUpdate(version,full){
  if(!bundled||smoke||upgrading||busy||scheduled||!offer||version!==offer.version)throw Error('请在安装版空闲时重新检查更新')
  const candidate=offer
  upgrading=true
  let download
  try{
    const next=await updates.choose(candidate,process.resourcesPath,full)
    if(next.standalone&&!full)throw Error('运行环境已改变，请重新检查并确认完整安装')
    upgradeAbort=new AbortController()
    download=await updates.download(fetchUpdate,next,app.getPath('temp'),percent=>{
      if(!win.isDestroyed())win.webContents.send('update',{event:'upgrade.progress',data:{percent}})
    },upgradeAbort.signal)
    upgradeAbort=null
    if(busy||scheduled||win.isDestroyed())throw Error('有任务执行中，已取消更新')
    accounts.saveForReopen()
    await updates.launch(download,app)
    closing=true
    setImmediate(()=>app.quit())
    return true
  }catch(error){
    upgrading=false
    upgradeAbort=null
    updates.discard(download)
    throw error
  }
}
function requestWorker(op,data){
  return new Promise((resolve,reject)=>{
    const id=++n
    pending.set(id,{resolve,reject})
    worker.stdin.write(JSON.stringify({id,op,data})+'\n')
  })
}
const fileShelf=require('./lib/file-shelf.cjs').createShelf({
  pick:async()=>{
    const picked=await dialog.showOpenDialog(win,{title:'选择本次整理的文件夹',properties:['openDirectory']})
    return !picked.canceled&&picked.filePaths[0]
  },
  blocked:()=>[process.env.SystemRoot,process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.ProgramData,app.getAppPath(),path.dirname(process.execPath),home],
  available:()=>!busy&&!upgrading&&!closing
})
async function serve(op,data){
  if(op==='fileShelf')return fileShelf(accounts,data)
  if(['assistList','assistAbort','assistSend'].includes(op))return textSession.handle(accounts,op,data)
  if(op==='restoreKeys')throw Error('仅允许启动时恢复')
  if(op==='savedModels')return secrets.list(accounts)
  if(op==='saveModel'){
    secrets.put(accounts,data)
    return secrets.list(accounts)
  }
  if(op==='deskNotice')return alerts.handle(data)
  if(op==='workspacePath'){
    if(![data.from,data.to].every(p=>typeof p==='string'&&path.isAbsolute(p)))throw Error('无效项目路径')
    const relative=path.relative(data.from,data.to)||'.'
    return {relative,absolute:path.isAbsolute(relative)}
  }
  if(op==='copyMessage'){
    if(typeof data.text!=='string'||data.text.length>1000000)throw Error('复制内容无效')
    if(smoke)win.webContents.send('update',{event:'smoke.copy',data:{text:data.text}})
    else try{await require('electron').clipboard.writeText(data.text)}
    catch{throw Error('文字复制失败，请重试')}
    return true
  }
  if(op==='pauseUpdate'){upgradeAbort?.abort();return !!upgradeAbort}
  if(op==='checkUpdates')return checkForUpdates()
  if(op==='installUpdate')return installUpdate(data.version,data.full===true)
  if(upgrading&&['start','moveStorage'].includes(op))throw Error('更新中，请稍候')
  if(op.startsWith('asset'))return serveAsset(op,data)
  if(op==='quit'){closing=true;setImmediate(()=>win.close());return true}
  if(op==='history'){
    return historyStore.request(accounts,data,smoke?null:
      value=>locationStore.remapHistory(value,data.name,accounts.user.id,home,selectedLocation.meta))
  }
  const owner=accounts.user.id==='owner'
  const folder=owner?home:path.join(home,'profiles',accounts.user.id)
  if(op==='diskAnalysis')return diskAnalysis.handle(data,accounts.generation,owner)
  if(op==='storage')return {home:folder,scheduled:owner?scheduled:null}
  if(['chooseStorage','moveStorage','cancelStorage'].includes(op)){
    if(!owner||smoke||busy)throw Error('只能由主账户在空闲时迁移')
    if(op==='chooseStorage'){
      proposed=null
      const res=await dialog.showOpenDialog(win,{title:'选择父目录，将新建 Harness 文件夹',properties:['openDirectory','createDirectory']})
      if(!res.canceled)proposed=locationStore.target(home,res.filePaths[0])
      return proposed
    }
    const dest=op==='cancelStorage'?null:proposed
    if(op==='moveStorage'&&(!dest||dest!==data.target))throw Error('请重新选择目录')
    locationStore.save(pointer,home,dest)
    scheduled=dest
    proposed=null
    return true
  }
  if(!worker)boot()
  if(op==='editConfigReference'){
    if(busy||upgrading)throw Error('请先等待当前任务完成')
    const roots=smoke?[home]:require('./lib/folders.cjs').fixed()
    return require('./lib/config-edits.cjs').edit(data,{account:accounts,roots,
      pick:async()=>{const p=await dialog.showOpenDialog(win,{title:'选择替换引用的同类型文件',properties:['openFile']});return !p.canceled&&p.filePaths[0]},
      confirm:async(detail,undo)=>(await dialog.showMessageBox(win,{type:'warning',title:'SG Harness',
        message:undo?'恢复这份配置？':'确认修改这一处文件引用？',detail,buttons:['取消',undo?'备份并恢复':'备份并修改'],defaultId:0,cancelId:0})).response===1})
  }
  if(op==='inspectLocal'){
    const finder=require('./lib/folders.cjs')
    const roots=smoke?[home]:finder.fixed()
    const workspace=await finder.directory(data.workspace,roots)
    if(!workspace)throw Error('当前工作区不可用')
    const appDirs=smoke?[home]:[roaming,process.env.LOCALAPPDATA]
    let selectedFile
    if(data.request?.pickConfig){
      const media=data.request.action==='obs'
      const pick=await dialog.showOpenDialog(win,{
        title:media?'仅本次读取所选 OBS 场景集，提取素材引用':'仅本次读取所选配置，提取文件引用',
        buttonLabel:'允许读取一次',properties:['openFile'],
        filters:[{name:media?'OBS 场景集':'文本配置',extensions:media?['json']:['json','jsonc','ini','cfg','conf','yaml','yml','toml','xml','properties']}]
      })
      if(pick.canceled||!pick.filePaths[0])return {cancelled:true}
      selectedFile=pick.filePaths[0]
    }
    const result=await require('./lib/inspect.cjs').inspectLocal(data.request,{roots,workspace,appDirs,selectedFile,
      projects:[workspace,...(Array.isArray(data.projects)?data.projects.slice(0,9):[]),root],
      personal:smoke?[]:['desktop','documents','downloads'].map(key=>app.getPath(key))})
    return data.request.preview?require('./lib/config-edits.cjs').attest(accounts.master,result):result
  }
  if(op==='findDirectory'||op==='revealDirectory'||op==='openDocument'){
    const finder=require('./lib/folders.cjs')
    const roots=smoke?[home]:finder.fixed()
    if(op==='openDocument'){
      const file=await finder.localFile(data.path,roots)
      if(!file)throw Error('文件不存在或不是本地普通文件')
      if(!finder.readable.test(file)||data.reveal){
        if(!smoke)shell.showItemInFolder(file)
        return '已请求在资源管理器中定位文件'
      }
      if(!smoke){
        const error=await shell.openPath(file)
        if(error){shell.showItemInFolder(file);throw Error('默认程序打开失败，已定位文件。'+error)}
      }
      return '已交给系统默认应用打开'
    }
    if(op==='findDirectory'){
      return finder.findFolders(data.query,{roots,file:data.file===true,
        projects:[...(Array.isArray(data.projects)?data.projects.slice(0,10):[]),root],
        personal:smoke?[]:['desktop','documents','downloads'].map(key=>app.getPath(key))})
    }
    const dir=await finder.directory(data.path,roots)
    if(!dir)throw Error('目录已失效，或不在本机固定磁盘')
    if(!smoke){
      const error=await shell.openPath(dir)
      if(error)throw Error(error)
    }
    return true
  }
  if(op==='pick'){
    const res=await dialog.showOpenDialog(win,{defaultPath:data.defaultPath||path.join(folder,'projects'),properties:['openDirectory','createDirectory']})
    return res.filePaths[0]
  }
  if(op==='openLink'){
    const url=new URL(data.href)
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('链接不可用')
    return shell.openExternal(url.href)
  }
  if(op==='visit'){
    const u=new URL(data.url)
    if(u.hostname!=='127.0.0.1'||u.protocol!=='http:'||!u.port)throw Error('Invalid preview')
    return shell.openExternal(u.href)
  }
  if(dead)throw Error('无法启动 Python，请检查环境')
  if(op==='start'){
    if(busy>=20)throw Error('等待任务过多')
    const {assetInputs=[],...task}=data
    delete task.attachmentData
    if(['api','local'].includes(task.provider)&&!task.key)task.key=secrets.lookup(accounts,task)
    if(!Array.isArray(assetInputs)||assetInputs.length>9)throw Error('最多 9 个附件')
    if(assetInputs.length)task.attachmentData=assetInputs.map(({id,text,sample,audio,archive})=>{
      const store=assets(),a=store.get(id)
      const video=a.mime.startsWith('video/'),image=a.mime.startsWith('image/')
      if(a.size>(video?1024:100)*1024*1024)throw Error('单个文件 100 MB，视频 1 GB')
      if(audio){
        if(!(video||a.mime.startsWith('audio/'))||typeof audio.content!=='string'||audio.content.length>8*1024*1024||
           !audio.content.startsWith('UklGR')||!Array.isArray(audio.ranges)||![1,3].includes(audio.ranges.length)||
           !audio.ranges.every(r=>Array.isArray(r)&&r.length===2&&r.every(Number.isFinite)))throw Error('音轨数据异常')
        if(!sample)return {name:a.name,audio,partial:!!audio.partial}
      }
      if(a.mime.startsWith('audio/'))throw Error('未提取到音频')
      if(video||image&&a.size>6*1024*1024){
        if(typeof sample!=='string'||sample.length>10*1024*1024||!sample.startsWith('/9j/'))throw Error('画面提取失败')
        return {name:a.name+(video?'（视频抽帧）.jpg':'.jpg'),mime:'image/jpeg',content:sample,partial:true,audio}
      }
      if(a.mime==='application/zip'||/\.(?:zip|docx|xlsx|pptx)$/i.test(a.name)){
        if(typeof archive?.text!=='string'||!archive.text.trim()||archive.text.length>40000)throw Error('压缩文档没有可读正文')
        return {name:a.name,text:archive.text,partial:!!archive.partial}
      }
      if(/\.pdf$/i.test(a.name)){
        if(typeof text!=='string'||!text.trim()||text.length>40000)throw Error('PDF 正文不可用')
        return {name:a.name,text,partial:text.endsWith('（PDF 仅截取前段）')}
      }
      const length=image?a.size:Math.min(a.size,512*1024)
      return {name:a.name,mime:a.mime,partial:length<a.size,content:Buffer.concat([...store.read(a,0,length-1)]).toString('base64')}
    })
    data=task
    busy++
  }
  if(op==='account'&&data.action==='edit'){
    if(busy)throw Error('请在任务结束后编辑模型')
    const before=(await requestWorker('accounts',{})).rows[data.id]
    if(!before)throw Error('账号已移除，请刷新列表')
    const result=await requestWorker(op,data)
    const after=result.rows[data.id]
    if(!after.url||after.provider==='configured')return result
    // Keep the vault binding in sync for model-only edits. Never expose it to the renderer.
    if(!data.key?.trim()&&before.url===after.url&&before.model===after.model)return result
    try{
      const previous=secrets.router(accounts).find(r=>r.routerId===data.id&&r.provider===before.provider&&
        r.model===before.model&&r.url.replace(/\/+$/,'')===before.url.replace(/\/+$/,''))
      const key=data.key?.trim()||(before.url===after.url&&previous?.key)||''
      if(!key&&after.provider==='api')throw Error('未找到密钥')
      if(key)secrets.put(accounts,{...after,key},data.id)
      else secrets.remove(accounts,data.id)
    }catch{
      await requestWorker('account',{action:'forget',id:data.id})
      throw Error('模型资料已更新，但密钥保存失败。请检查本机存储并重新保存密钥。')
    }
    return result
  }
  if(op==='account'&&data.action==='add'&&data.reuseDirect){
    const saved=secrets.list(accounts).find(r=>r.provider===data.provider&&r.url===data.url&&r.model===data.model)
    if(!saved)throw Error('直连配置已变化，请重新选择')
    const key=secrets.lookup(accounts,saved)
    if(!key)throw Error('未找到当前账户的直连密钥')
    data={...data,key}
  }
  if(op==='account'&&data.action==='unlock'&&data.reuseDirect){
    const entry=(await requestWorker('accounts',{})).rows[data.id]
    const saved=entry?.locked&&secrets.list(accounts).find(r=>r.provider===entry.provider&&
      r.url===entry.url.replace(/\/+$/,'')&&r.model===entry.model)
    if(!saved)throw Error('未找到匹配的直连密钥')
    data={...data,key:secrets.lookup(accounts,saved)}
  }
  return requestWorker(op,data).then(async result=>{
    if(op==='account'){
      if(['forget','remove'].includes(data.action))secrets.remove(accounts,data.id)
      if(['unlock','add'].includes(data.action)&&data.key?.trim()){
        const entry=data.action==='add'?Object.values(result.rows).find(r=>r.url&&r.name===data.name.trim()&&r.provider===data.provider):result.rows[data.id]
        if(!entry)throw Error('未找到对应账号，密钥未保存')
        try{
          secrets.put(accounts,{...entry,key:data.key},entry.id)
          if(!secrets.router(accounts).some(r=>r.routerId===entry.id&&r.key===data.key.trim()))throw Error()
        }catch{
          await requestWorker('account',{action:'forget',id:entry.id})
          throw Error('未能将密钥写入本机账户，请检查存储空间后重新保存')
        }
      }
    }
    return result
  }).catch(err=>{if(op==='start')busy=Math.max(0,busy-1);throw err})
}
{
  app.on('second-instance',()=>{if(win&&!smoke){win.restore();win.focus()}})
  app.whenReady().then(async()=>{
    const ico=app.isPackaged?path.join(path.dirname(process.execPath),'SG Harness.ico'):path.join(__dirname,'desktop','icon.ico')
    const useIco=process.platform==='win32'&&fs.existsSync(ico)
    win=new BrowserWindow({width:1370,height:895,minWidth:930,minHeight:650,show:!smoke,
      icon:useIco?ico:path.join(__dirname,'desktop','icon.png'),backgroundColor:'#fafaf9',autoHideMenuBar:true,titleBarStyle:'hidden',
      // Windows native captions sit above Chromium's modal backdrop.
      titleBarOverlay:process.platform==='win32'?false:{color:'#ffffff',symbolColor:'#555555',height:48},
      webPreferences:{preload:path.join(__dirname,'preload.cjs'),backgroundThrottling:!smoke,sandbox:true,contextIsolation:true,nodeIntegration:false}})
    if(process.platform==='win32'){
      const syncCaption=()=>win.webContents.send('caption-state',win.isMaximized())
      win.on('maximize',syncCaption)
      win.on('unmaximize',syncCaption)
      win.webContents.on('did-finish-load',syncCaption)
      ipcMain.on('caption-action',(event,action)=>{
        if(win.isDestroyed()||event.senderFrame!==win.webContents.mainFrame)return
        if(action==='minimize')win.minimize()
        else if(action==='maximize')win.isMaximized()?win.unmaximize():win.maximize()
        else if(action==='close')win.close() // Keep the usual busy/upgrade checks.
      })
      win.setAppDetails({
        appId,relaunchDisplayName:'SG Harness',
        relaunchCommand:'"'+process.execPath+'"'+(app.isPackaged?'':' "'+__dirname+'"'),
        ...(useIco||app.isPackaged?{appIconPath:useIco?ico:process.execPath,appIconIndex:0}:{})
      })
    }
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
    win.webContents.on('will-navigate',(e,url)=>{if((e.url||url)!==win.webContents.getURL())e.preventDefault()})
    win.webContents.session.setPermissionRequestHandler((_,__,cb)=>cb(false))
    for(const event of ['did-start-loading','render-process-gone','destroyed'])win.webContents.on(event,diskAnalysis.stop)
    win.on('focus',()=>win.flashFrame(false))
    let flushingHistory=false
    win.on('blur',historyStore.flush)
    win.on('close',e=>{
      if(upgrading&&!closing){e.preventDefault();return}
      if(!smoke&&busy&&!closing){
        e.preventDefault()
        win.webContents.send('update',{event:'quit.request',data:{}})
        return
      }
      if(!e.defaultPrevented&&historyStore.busy){
        e.preventDefault()
        if(!flushingHistory){
          flushingHistory=true
          historyStore.drain().then(()=>{
            flushingHistory=false
            if(!win.isDestroyed())win.close()
          },()=>{
            flushingHistory=false
            // Keep the editor and its existing save-error notice visible.
            closing=false
          })
        }
        return
      }
      if(!e.defaultPrevented&&!smoke)accounts?.saveForReopen()
    })
    if(smoke){
      win.webContents.on('console-message',event=>console.log(event.message))
      setTimeout(()=>app.exit(2),240000).unref()
    }
    if(smoke)await win.webContents.session.clearStorageData({storages:['localstorage']})
    // Start the static shell before opening the account vault. IPC waits
    // for authentication before any personal data can reach the renderer.
    const loading=win.loadFile('desktop/index.html')
    const identity=path.join(home,'identity')
    fs.mkdirSync(identity,{recursive:true})
    accounts=new (require('./lib/accounts.cjs').Accounts)(identity,safeStorage,Date.now,()=>require('./lib/hello.cjs').verifyHello(win))
    restoring=accounts.restoreOnOpen().then(reopened=>{
      if(reopened&&accounts.user&&!worker&&!closing&&!win.isDestroyed())boot()
    })
    protocol.handle('harness-media',async req=>{
      const match=/^harness-media:\/\/local\/(\d+)\/([a-f0-9-]{36})$/.exec(req.url)
      if(!match||!['GET','HEAD'].includes(req.method))return new Response(null,{status:404})
      try{return await accounts.dispatch('previewAsset',{},Number(match[1]),async()=>{
        const store=pictures.items.has(match[2])?await pictures.open(match[2]):assets()
        return store.response(req,match[2])
      },stop)}
      catch{return new Response(null,{status:403})}
    })
    setInterval(async()=>{
      if(!accounts.expired()||win.isDestroyed())return
      if(busy){worker?.kill();busy=false}
      if(await accounts.expire(stop))win.reload()
    },1500).unref()
    await Promise.all([loading,restoring])
    if(smoke&&!interactiveSmoke){
      try{
        await require('./desktop/smoke.cjs')(win,home)
        console.log('Desktop smoke PASS')
        app.quit()
      }catch(e){console.error(e);app.exit(1)}
    }
  })
  app.on('window-all-closed',()=>app.quit())
  app.on('will-quit',()=>{void historyStore.close();diskAnalysis.stop();textSession.stop();worker?.stdin.end()})
}
