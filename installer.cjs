'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {execFileSync}=require('node:child_process')
const {version}=require('./package.json')


async function installer(){
  const python=path.join(__dirname,'dist','SG Harness','resources','python')
  const versionTag='v'+version
  const dist=path.join(__dirname,'dist')
  const {publisher,publish}=require('./release.cjs')
  const key=publisher()
  if(!fs.existsSync(path.join(python,'python.exe')))throw Error('请先运行 python runtime.py')
  const stage=fs.mkdtempSync(path.join(dist,'package-'))
  fs.cpSync(python,path.join(stage,'resources','python'),{recursive:true})
  execFileSync(process.execPath,['build.cjs','--installer'],{stdio:'inherit',windowsHide:true,env:{...process.env,SG_BUILD_STAGE:stage}})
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
