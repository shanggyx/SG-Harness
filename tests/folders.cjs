'use strict'
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path')
const {findFolders,directory}=require('../lib/folders.cjs')
const {inspectLocal}=require('../lib/inspect.cjs')
const {folderIntent,inspectionIntent,localIntent,savedDiagnosis,deniedLookup,guardInspection}=require('../desktop/folders.js')
;(async()=>{
  assert.deepEqual(folderIntent('帮我打开华为文件夹'),{query:'华为',open:true})
  assert.deepEqual(folderIntent('请打开“工作 文档”目录'),{query:'工作 文档',open:true})
  assert.equal(folderIntent('/finddir 华为').open,false)
  assert.equal(folderIntent('打开一个文件夹然后删除文件'),null)
  assert.equal(folderIntent('编写打开华为文件夹的代码'),null)
  assert.deepEqual(folderIntent('帮我打开 handbook.pdf'),{query:'handbook.pdf',file:true,open:true})
  assert.equal(folderIntent('打开 https://example.invalid/a.pdf'),null)
  assert(!require('../lib/folders.cjs').readable.test('a.pdf.exe'))
  const history=[{turn:'test',kind:'user',text:'打开 logo.png'},{turn:'test',kind:'folder',file:true}]
  for(const text of ['OBS 里的配置好像有这个，你看看是哪个','OBS 里的配置好像有这个 logo.png，你看看是哪个','/refs OBS logo.png'])
    assert.deepEqual(inspectionIntent(text,history),{action:'refs',scope:'OBS',query:'logo.png'})
  assert.equal(inspectionIntent('OBS 里的配置好像有这个，你看看是哪个').action,'obs')
  for(const q of ['E 盘有 logo.png 啊','看看 E 盘有没有 logo.png','在 E 盘找找 logo.png','logo.png 在 E 盘吗','E盘有没有logo.png？'])
    assert.deepEqual(localIntent(q),{action:'find',drive:'E',query:'logo.png',file:true,open:false},q)
  assert.deepEqual(localIntent('打开 E 盘的 logo.png'),{action:'find',drive:'E',query:'logo.png',file:true,open:true})
  assert.deepEqual(localIntent('查询 F 盘有没有 index.js'),{action:'find',drive:'F',query:'index.js',file:true,open:false})
  for(const q of ['打开并编辑 log.txt','打开英语教材，复制到备份目录','查找电影并移动到备份目录'])
    assert.equal(localIntent(q),null,q)
  assert.equal(localIntent('看看 E 盘有没有').action,'clarify')
  assert.equal(inspectionIntent('那 E 盘呢',history).query,'logo.png')
  assert.equal(inspectionIntent('那 E 盘呢',[{kind:'bot',text:'打开 logo.png'}]).action,'clarify')
  assert.equal(inspectionIntent('看看 E 盘有没有 GNN 文件夹').file,false)
  assert.equal(localIntent('打开 OBS 设置看看现在缺失的 logo').action,'obs')
  for(const q of ['不要打开 E 盘的 logo.png','编写一个在 E 盘查找 logo.png 的脚本','帮我修改 OBS 设置','解释一下为什么 E 盘有 logo.png','打开 https://example.com/logo.png','检查 E 盘后删除 logo.png'])
    assert.equal(localIntent(q),null,q)
  assert.equal(inspectionIntent('列一下当前工作区下的文件夹').only,'dirs')
  assert.equal(inspectionIntent('列出 F 盘有哪些文件夹').query,'F:\\')
  assert.equal(inspectionIntent('列一下 F:\\Software\\OBS 下面的文件夹').query,'F:\\Software\\OBS')
  assert.equal(inspectionIntent('在F盘查找 logo.png').drive,'F')
  assert.equal(inspectionIntent('看看当前目录里的文件').query,'.')
  for(const text of ['分析项目目录结构','帮我删除 F 盘的 OBS 文件夹','解释如何查看文件夹','打开 logo.png','/diff','查看配置并修改文件','如何在代码里列出所有文件','列出目录然后运行脚本','列出项目下的文件并总结'])assert.equal(inspectionIntent(text),null,text)
  assert.equal(inspectionIntent('在 F 盘找一下 logo.png').drive,'F')
  assert.equal(inspectionIntent('列出 F 盘所有文件夹').query,'F:\\')
  assert.equal(inspectionIntent('列出 F:/Software/OBS 的子目录').query,'F:/Software/OBS')
  assert.equal(inspectionIntent('查看这个目录的内容',[{kind:'folder',paths:['D:/demo']}]).query,'D:/demo')
  const prompt='你看看 OBS 现在缺失的 logo.png 是为什么'
  const recent=[{kind:'folder',action:'refs',query:'logo.png',rows:[{path:'C:/config/obs-studio/basic/scenes/demo.json',reference:'C:/old/logo.png',detail:'来源「图像」',status:'未找到文件或路径不可访问'}]},
    {kind:'folder',action:'find',file:true,message:'E 盘找到 4 个「logo.png」',query:'logo.png',rows:[{path:'E:/posters/logo.png'}]}]
  for(const q of [prompt,'为什么 OBS 找不到 logo.png','OBS 为啥不显示 logo.png','帮我检查 OBS 的 logo.png 加载失败的原因','OBS 找不到这张图怎么回事']){
    const d=inspectionIntent(q,recent)
    assert.equal(d?.action,'obs',q)
    assert.equal(d.query,'logo.png',q)
    assert.equal(d.drive,'E')
    assert.equal(d.explain,true)
  }
  assert.equal(inspectionIntent('OBS 为什么找不到“我的 海报.png”').query,'我的 海报.png')
  assert.equal(inspectionIntent('那为什么',recent.slice(0,1)).query,'logo.png')
  assert.equal(inspectionIntent('为什么项目里找不到 app.py',recent.slice(0,1)),null)
  assert.equal(inspectionIntent('为什么编译失败',recent.slice(0,1)),null)
  for(const q of ['为什么 OBS 录屏会黑屏','讲讲为什么 OBS 会丢失图片','帮我写个检查 OBS 缺失素材的脚本','不要读取 OBS 缺失的 logo.png','帮我把 OBS 丢失的 logo.png 替换为别的图'])
    assert.equal(localIntent(q),null,q)
  const saved=savedDiagnosis(localIntent(prompt),recent)
  assert.match(saved.hint,/C:\/old\/logo.png/)
  assert.match(saved.hint,/1 个同名候选/)
  assert.match(saved.hint,/不能断定/)
  assert.equal(saved.rows.length,0)
  assert.equal(deniedLookup({kind:'activity',rows:[{evidence:{failure:'permission check failed'}}]}),true)
  assert(!savedDiagnosis(localIntent(prompt),recent.map(m=>({...m,excluded:true}))).hint.includes('C:/old'))
  const request=localIntent(prompt)
  const savedTurn={kind:'folder',...request,...saved}
  const archived=[{kind:'folder',...request,at:1000,message:'已检查 2 项',rows:[{reference:'D:/asset/logo.png'}]},savedTurn]
  const historyRequest=inspectionIntent('只看上次的检查结果',archived)
  assert(historyRequest.savedOnly)
  const past=savedDiagnosis(historyRequest,archived)
  assert.match(past.hint,/已检查 2 项/)
  assert.equal(past.rows.length,0)
  const blockedRead=(p,tool='read_file')=>({kind:'activity',turn:'denied',rows:[
    {evidence:{tool,problem:'denied',fields:{'文件路径':p}}},
    {evidence:{diagnostic:{code:'denied',facts:{'工具拒绝访问':1}}}}
  ]})
  const user={kind:'user',turn:'denied',text:prompt}
  assert.deepEqual(guardInspection(request,[savedTurn,savedTurn]),request)
  for(const text of ['再查一次','现在呢','重新检查','请再看一下','刷新']){
    const d=inspectionIntent(text,[savedTurn])
    assert.equal(d?.action,'obs',text)
    assert.equal(d.query,'logo.png')
  }
  assert.equal(inspectionIntent('重新检查',[savedTurn,{kind:'bot',text:'其他话题'}]),null)
  assert.equal(guardInspection(request,[user,blockedRead('relative/test.json')]).savedOnly,true)
  assert.deepEqual(guardInspection(request,[user,blockedRead('x','write_file')]),request)
  assert.deepEqual(guardInspection(request,[user,{kind:'activity',turn:'denied',rows:[{evidence:{diagnostic:{code:'permission'}}}]}]),request)
  assert.deepEqual(guardInspection(localIntent('为什么 VLC 找不到 film.mp4'),[user,blockedRead('')]).savedOnly,undefined)
  const legacy={kind:'activity',turn:'denied',rows:[{evidence:{failure:'permission check failed for read_file "C:\\Apps\\Demo\\app.ini": user denied permission'}}]}
  assert.deepEqual(guardInspection(request,[user,legacy]).excludedPaths,['C:/Apps/Demo/app.ini'])
  // Keep fixture paths and the allowed root identical under Windows junctions.
  const home=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'localFolders-'))
  const a=path.join(home,'面试','华为'),b=path.join(home,'文档','华为')
  try{
    const opts={roots:[home],workspace:home,appDirs:[home]}
    const cases=[
      ['为什么 VS Code 加载不了 banner.webp','VSCode','Code/User/settings.json','banner.webp'],
      ['PotPlayer 现在的 intro.wav 找不到了，怎么回事','PotPlayer','PotPlayer/player.ini','intro.wav'],
      ['看看剪映配置里引用的片头.mp4 为啥丢了','剪映','剪映/draft.json','片头.mp4'],
      ['这个项目配置里的 weights.onnx 为什么加载失败','.','model.yaml','weights.onnx'],
      ['为什么 Blender 找不到纹理 brick.jpg','Blender','Blender/export.json','brick.jpg'],
      ['找一下 VLC 配置里谁引用了 bg.mp3','VLC','VLC/media.toml','bg.mp3'],
      ['VLC 里的 caption.srt 为什么不显示','VLC','VLC/sub.cfg','caption.srt'],
      ['帮我检查“Studio One”配置里“主题 音轨.wav”找不到的原因','Studio One','Studio One/session.jsonc','主题 音轨.wav']
    ]
    const dirs=new Set()
    for(const [question,scope,relative,name] of cases){
      const request=localIntent(question)
      assert.equal(request?.scope,scope,question)
      assert.equal(request.query,name,question)
      assert.equal(request.action,'refs')
      assert(!request.open)
      const file=path.join(home,relative),base=path.dirname(file),target=path.join(home,name)
      for(let d=base;d!==home;d=path.dirname(d))dirs.add(d)
      await fs.mkdir(base,{recursive:true})
      const str=target.replaceAll('\\','/')
      const text=file.endsWith('.json')?JSON.stringify({file:target,api_key:'private_marker/'+name}):
        file.endsWith('.jsonc')?'// settings\n{\n "path": '+JSON.stringify(target)+',\n}':
        '# ignored '+name+'\nfile'+(file.endsWith('yaml')?': ':'=')+'"'+str+'"\npassword=private_marker/'+name
      await fs.writeFile(file,text)
      try{
        const result=await inspectLocal(request,opts)
        assert.equal(result.rows.length,1,question)
        assert.equal(result.rows[0].missing,true,question)
        assert.equal(result.rows[0].reference,target)
        assert(!JSON.stringify(result).includes('private_marker'))
        await fs.writeFile(target,'ok')
        assert.equal((await inspectLocal(request,opts)).rows[0].target,target)
        const context=[{kind:'folder',...request,...result}]
        assert.equal(inspectionIntent('那为什么',context).scope,scope)
        assert.match(savedDiagnosis(request,context).hint,/原路径缺失/)
        assert(!savedDiagnosis({...request,scope:'Other'},context).hint.includes(target))
      }finally{
        await fs.unlink(file)
        await fs.unlink(target).catch(()=>{})
      }
    }
    for(const d of dirs)await fs.rmdir(d)
    assert.equal(inspectionIntent('在 VLC 配置里看看这个文件',[{kind:'folder',action:'find',query:'bg.mp3',file:true}]).query,'bg.mp3')
    for(const q of ['为什么项目里找不到 app.py','教我编写 VLC 配置引用 bg.mp3 的脚本','不要读取 Blender 配置里的 brick.jpg','为什么 VS Code 卡顿','帮我修复播放器缺失的声音.wav','怎么实现加载 banner.webp','为什么找不到 banner.webp','删除 VLC 配置里的 bg.mp3'])assert.equal(localIntent(q),null,q)
    assert.equal(localIntent('列出 VS Code 配置文件').scope,'VSCode')
    assert.equal(localIntent('打开 OBS 文件夹').open,true)
    assert.equal(localIntent('为什么 VS Code 找不到 hello.py').query,'hello.py')
    assert.equal(localIntent('请查看 VLC 配置里用了哪一个字幕.srt').scope,'VLC')
    assert.equal(localIntent('看看 "D:\\Test App" 下的配置里为什么加载不了字幕.srt').scope,'D:\\Test App')
    const ask=inspectionIntent('为什么 VLC 配置里的字幕丢失了')
    assert.equal(ask.action,'clarify')
    assert.equal(inspectionIntent('双语.srt',[{kind:'folder',...ask}]).query,'双语.srt')
    assert.equal(inspectionIntent('那为什么',[{kind:'folder',action:'refs',scope:'VLC',query:'intro.wav'},{kind:'bot',text:'无关回复'}]),null)
    console.log('PASS cross-application lookups',cases.length)
    const scene=path.join(home,'obs-studio','basic','scenes')
    const cfg=path.join(scene,'test.json'),secret=path.join(scene,'credentials.json')
    const target=path.join(home,'logo.png')
    const lookup=()=>inspectLocal(inspectionIntent('OBS 里的配置好像有这个，你看看是哪个',history),opts)
    await fs.mkdir(scene,{recursive:true})
    const ini=path.join(home,'obs-studio','user.ini')
    try{
      await fs.writeFile(cfg,JSON.stringify({sources:[{name:'图像',settings:{file:target}}],token:'private_marker logo.png',other:'mylogo.png'}))
      await fs.writeFile(ini,'SceneCollectionFile=test.json')
      await fs.writeFile(secret,'private_marker logo.png')
      const other=path.join(scene,'else.json')
      const guarded=guardInspection(request,[user,blockedRead(cfg.toUpperCase()),blockedRead(ini),savedTurn])
      const originalOpen=fs.open,opened=[]
      fs.open=async(file,...args)=>{opened.push(file);return originalOpen(file,...args)}
      try{
        await fs.writeFile(other,JSON.stringify({sources:[{name:'其他场景',settings:{file:target}}]}))
        const inventory=await inspectLocal(inspectionIntent('列出 OBS 配置文件'),opts)
        assert.equal(inventory.rows.length,2)
        assert.match(inventory.hint,/列出 2 个/)
        assert.deepEqual(opened,[])
        const partial=await inspectLocal(guarded,opts)
        assert.equal(partial.partial,true)
        assert.equal(partial.rows.length,1)
        assert.match(partial.rows[0].detail,/其他场景/)
        assert.match(partial.hint,/跳过 1 个未授权路径/)
        assert.deepEqual(opened,[other])
        opened.length=0
        await inspectLocal({...guarded,explain:false},opts)
        assert.deepEqual(opened,[other])
        const allBlocked=await inspectLocal({...guarded,excludedPaths:[cfg,other]},opts)
        assert.equal(allBlocked.rows.length,0)
        assert.match(allBlocked.message,/无法确认/)
        const allowed=await inspectLocal({...guarded,excludedPaths:[target]},opts)
        assert(allowed.rows.every(r=>!r.target&&!r.missing&&r.status.includes('未授权')))
        opened.length=0
        const pick={...guarded,pickConfig:true,savedOnly:true}
        await assert.rejects(inspectLocal({...pick,selectedFile:other},opts))
        const chosen=await inspectLocal(pick,{...opts,selectedFile:other})
        assert.deepEqual(opened,[other])
        assert.equal(chosen.rows[0].reference,target)
        assert.equal(chosen.rows[0].missing,undefined)
        await assert.rejects(inspectLocal(pick,{...opts,selectedFile:secret}))
        assert.deepEqual(opened,[other])
      }finally{fs.open=originalOpen;await fs.unlink(other)}
      console.log('PASS scoped read exclusions, independent scenes, old answers, explicit one-file consent')
      const absent=await lookup()
      assert.equal(absent.rows.length,1)
      assert.equal(absent.rows[0].reference,target)
      assert.match(absent.rows[0].detail,/当前场景集.*图像/)
      assert(!JSON.stringify(absent).includes('private_marker'))
      assert(!absent.rows[0].target)
      const obs=()=>inspectLocal(localIntent('打开 OBS 设置看看现在缺失的 logo'),opts)
      const diagnose=()=>inspectLocal(localIntent(prompt),opts)
      const diagnostic=await diagnose()
      assert.match(diagnostic.message,/原路径已不存在/)
      assert.match(diagnostic.hint,/不会自动关联/)
      await assert.rejects(inspectLocal({...localIntent(prompt),savedOnly:true},opts))
      const missing=await obs()
      assert.equal(missing.rows[0].missing,true)
      assert.match(missing.rows[0].detail,/当前场景集.*图像/)
      assert(!JSON.stringify(missing).includes('private_marker'))
      await fs.writeFile(target,'demo')
      assert.equal((await obs()).rows.length,0)
      assert.match((await diagnose()).message,/引用文件存在/)
      await fs.writeFile(cfg,JSON.stringify({sources:[{settings:{file:'relative/logo.png'}}]}))
      assert.match((await diagnose()).message,/无法核实/)
      await fs.writeFile(cfg,'not JSON')
      assert.match((await diagnose()).message,/资料不足/)
      await fs.writeFile(cfg,JSON.stringify({sources:[{name:'图像',settings:{file:target}}]}))
      assert.equal((await inspectLocal(localIntent('打开 OBS 设置'),opts)).rows[0].target,target)
      assert.equal((await lookup()).rows[0].target,target)
      const listing=await inspectLocal(inspectionIntent('列一下当前目录'),opts)
      assert.equal(listing.rows.length,2)
      assert((await inspectLocal(inspectionIntent('/ls "'+scene+'"'),opts)).rows.some(x=>x.path===cfg))
      await assert.rejects(inspectLocal({action:'list',query:'../escape'},opts))
      await assert.rejects(inspectLocal({action:'list',query:'\\\\server\\share'},opts))
      await assert.rejects(inspectLocal({action:'refs',scope:'..',query:'logo.png'},opts))
    }finally{
      for(const file of [cfg,ini,secret,target])await fs.unlink(file).catch(()=>{})
      for(const dir of [scene,path.dirname(scene),path.dirname(path.dirname(scene))])await fs.rmdir(dir)
    }
    await fs.mkdir(a,{recursive:true})
    assert.deepEqual((await findFolders('华为',opts)).paths,[a])
    await fs.mkdir(b,{recursive:true})
    assert.equal((await findFolders('华为',opts)).paths.length,2)
    for(const folder of [a,b])await fs.writeFile(path.join(folder,'book.pdf'),'demo')
    const options={...opts,projects:[home],file:true}
    const both=await findFolders('book.pdf',options)
    assert.equal((await findFolders('book.pdf',{...options,projects:[a],wide:true})).paths.length,2)
    const drive=home[0].toUpperCase()
    const scoped=await inspectLocal({action:'find',drive,query:'book.pdf',file:true},{...options,projects:[a]})
    assert.equal(scoped.rows.length,2)
    await assert.rejects(inspectLocal({action:'find',drive:'?',query:'book.pdf',file:true},opts))
    const one=await findFolders('book.pdf',{...options,projects:[a]})
    for(const folder of [a,b])await fs.unlink(path.join(folder,'book.pdf'))
    assert.equal(both.paths.length,2)
    assert.deepEqual(one.paths,[path.join(a,'book.pdf')])
    assert.deepEqual((await findFolders(a,opts)).paths,[a])
    assert.deepEqual((await findFolders('面试/华为',opts)).paths,[a])
    assert.equal((await findFolders('不存在',opts)).paths.length,0)
    assert.equal(await directory(path.dirname(home),opts.roots),null)
    await assert.rejects(findFolders('../other',opts))
    await fs.mkdir(path.join(home,'华为资料'))
    assert.equal((await findFolders('为资',opts)).approx,true)
  }finally{
    for(const f of ['面试/华为','文档/华为','面试','文档','华为资料'])await fs.rmdir(path.join(home,f)).catch(e=>{if(e.code!=='ENOENT')throw e})
    await fs.rmdir(home)
  }
  console.log('Local folder intents and matching passed')
})().catch(e=>{console.error(e);process.exitCode=1})
