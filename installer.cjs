'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {execFileSync}=require('node:child_process')
const {NtExecutable,NtExecutableResource,Data,Resource}=require('resedit')
const {version}=require('./package.json')


async function brand(stage,portable=false){
  const pngToIco=(await import('png-to-ico')).default
  const ico=await pngToIco(path.join(__dirname,'desktop','icon.png'))
  if(!portable)fs.writeFileSync(path.join(stage,'SG Harness.ico'),ico)
  const file=path.join(stage,'SG Harness.exe')
  const exe=NtExecutable.from(fs.readFileSync(file))
  const res=NtExecutableResource.from(exe)
  const icons=Data.IconFile.from(ico).icons.map(i=>i.data)
  Resource.IconGroupEntry.replaceIconsForResource(res.entries,1,1033,icons)
  const info=Resource.VersionInfo.fromEntries(res.entries)[0]
  info.setFileVersion(version+'.0')
  info.setProductVersion(version+'.0')
  info.setStringValues({codepage:1200,lang:1033},{
    CompanyName:'SG Harness',FileDescription:'SG Harness',InternalName:'SG Harness',
    ProductName:'SG Harness',OriginalFilename:'SG Harness.exe'
  })
  info.outputToResourceEntries(res.entries)
  res.outputResource(exe)
  fs.writeFileSync(file,Buffer.from(exe.generate()))
}


async function installer(){
  const python=path.join(__dirname,'dist','SG Harness','resources','python')
  const versionTag='v'+version
  const dist=path.join(__dirname,'dist')
  const {publisher,publish}=require('./release.cjs')
  const key=publisher()
  if(!fs.existsSync(path.join(python,'python.exe')))throw Error('请先运行 python runtime.py')
  const stage=fs.mkdtempSync(path.join(dist,'package-'))
  fs.cpSync(python,path.join(stage,'resources','python'),{recursive:true})
  execFileSync(process.execPath,['build.cjs'],{stdio:'inherit',windowsHide:true,env:{...process.env,SG_BUILD_STAGE:stage}})
  await brand(stage)
  const compiler=process.env.ISCC_PATH||'iscc.exe'
  const {split,legacy}=require('./delta.cjs')
  const delta=fs.mkdtempSync(path.join(dist,'delta-'))
  const runtime=await split(stage,delta)
  function compile(folder,extra=[]){
    execFileSync(compiler,['-q','-dStage='+folder,'-dAppVersion='+version,...extra,path.join(__dirname,'installer.iss')],{stdio:'inherit',windowsHide:true})
  }
  // The incremental bootstrapper pins this exact full installer, even offline.
  compile(stage)
  const setup=path.join(dist,'SG-Harness-Setup-'+version+'-x64.exe')
  const full=path.join(dist,'SG-Harness-Full-'+version+'-x64.exe')
  const fullHash=await require('./lib/update.cjs').hash(full)
  compile(delta,['-dDelta=1','-dLegacyHash='+legacy,'-dFullHash='+fullHash])
  await publish(key,setup,version,full,runtime)
  console.log(versionTag,setup,fs.statSync(setup).size)
}
if(require.main===module)installer().catch(e=>{console.error(e.message);process.exitCode=1})
