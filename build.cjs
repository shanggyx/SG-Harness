const fs=require('node:fs'), path=require('node:path')
const releases=require('./desktop/releases.js')
if(releases[0]?.version!==require('./package.json').version||releases.some(r=>!r.title||!r.version||!r.features?.length||!r.fixes?.length))throw Error('请先补全 desktop/releases.js 中的版本、功能与修复')
const dep=name=>require.resolve(name)
const icons=path.dirname(dep('lucide/package.json'))
function readerAssets(base){
  const mediaRoot=path.resolve(__dirname,'node_modules/mediabunny')
  const mediaDest=path.join(base,'mediabunny')
  fs.mkdirSync(mediaDest,{recursive:true})
  for(const file of ['dist/bundles/mediabunny.min.mjs','LICENSE']){
    fs.copyFileSync(path.join(mediaRoot,file),path.join(mediaDest,path.basename(file)))
  }
  const src=path.dirname(dep('katex/package.json')),out=path.join(base,'math')
  fs.mkdirSync(out,{recursive:true})
  for(const file of ['katex.min.js','katex.min.css','fonts'])fs.cpSync(path.join(src,'dist',file),path.join(out,file),{recursive:true})
  fs.copyFileSync(path.join(src,'LICENSE'),path.join(out,'LICENSE'))
}
if(process.argv.includes('--icons')){
  readerAssets(path.join(__dirname,'desktop'))
  fs.copyFileSync(path.join(icons,'dist/umd/lucide.min.js'),path.join(__dirname,'desktop/lucide.min.js'))
  fs.copyFileSync(path.join(icons,'LICENSE'),path.join(__dirname,'desktop/LICENSE'))
  require('./brand.cjs').writeIcon(path.join(__dirname,'desktop/icon.ico')).catch(e=>{console.error(e);process.exitCode=1})
  return
}
const runtime=process.env.SG_ELECTRON_DIST||path.dirname(require(dep('electron')))
const target=process.env.SG_BUILD_STAGE||path.join(__dirname,'dist','SG Harness')
const dest=path.join(target,'resources','app')
fs.mkdirSync(dest,{recursive:true})
if(!process.argv.includes('--app-only')){
  const marker=path.join(target,'resources','portable.flag')
  if(process.argv.includes('--installer')){
    if(fs.existsSync(marker))throw Error('请使用干净的安装包暂存目录')
  }else fs.writeFileSync(marker,'SG Harness portable\n')
  for(const f of fs.readdirSync(runtime)){
    // Electron can leave per-machine diagnostics beside the executable.
    if(/\.log$/i.test(f))continue
    fs.cpSync(path.join(runtime,f),path.join(target,f==='electron.exe'?'SG Harness.exe':f),{recursive:true})
  }
}
const files=['package.json','ui','main.cjs','preload.cjs','lib','desktop','intent_weights.json.gz','route_roles.json.gz','profiles','skills','routerlab',
             ...fs.readdirSync(__dirname).filter(f=>f.endsWith('.py')&&f!=='runtime.py')]
for(const file of files){
  fs.cpSync(path.join(__dirname,file),path.join(dest,file),{recursive:true,filter:f=>!f.includes('__pycache__')&&!/\.(?:dpapi|env|pyc|log|key|sqlite)$/i.test(f)})
}
for(const f of ['dist/umd/lucide.min.js','LICENSE']){
  fs.copyFileSync(path.join(icons,f),path.join(dest,'desktop',path.basename(f)))
}
if(process.platform==='win32'){
  const csc=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe')
  require('node:child_process').execFileSync(csc,['/nologo','/codepage:65001','/target:winexe','/optimize+',
    '/reference:System.Windows.Forms.dll','/out:'+path.join(dest,'SGUpdate.exe'),path.join(__dirname,'update-helper.cs')],
    {windowsHide:true,stdio:'inherit'})
}
// Batch the workbench scripts into one local read on slower Windows drives.
const web=path.join(dest,'desktop')
const filesInOrder=require('./desktop/workbench-files.js')
const combined=filesInOrder.map(file=>fs.readFileSync(path.join(web,file),'utf8')).join('\n;\n')
require('node:vm').createScript(combined)
fs.writeFileSync(path.join(web,'workbench.js'),combined)
const index=path.join(web,'index.html')
// Preserve stylesheet order and relative asset URLs. The math stylesheet
// lives in its own folder and retains its own relative font paths.
const html=fs.readFileSync(index,'utf8').replace('<script defer src="workbench-files.js"></script>','')
let styleIndex=0
const styles=html.replace(/(?:<link rel="stylesheet" href="[\w-]+\.css">\s*)+/g,group=>{
  const bundle='layout-'+(++styleIndex)+'.css'
  const contents=Array.from(group.matchAll(/href="([^"]+)"/g),m=>fs.readFileSync(path.join(web,m[1]),'utf8'))
  fs.writeFileSync(path.join(web,bundle),contents.join('\n'))
  return '<link rel="stylesheet" href="'+bundle+'">\n'
})
fs.writeFileSync(index,styles)
readerAssets(path.join(dest,'desktop'))
for(const name of ['koffi','@koromix/koffi-win32-x64']){
  const own=path.resolve(__dirname,'node_modules',name)
  fs.cpSync(own,path.join(dest,'node_modules',name),{recursive:true})
}
async function finish(){
  if(!process.argv.includes('--app-only')&&fs.existsSync(path.join(target,'SG Harness.exe')))
    await require('./brand.cjs').brand(target)
  console.log(path.join(target,'SG Harness.exe'))
}
finish().catch(e=>{console.error(e);process.exitCode=1})
