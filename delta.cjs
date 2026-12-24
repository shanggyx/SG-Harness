'use strict'
// Split the replaceable app layer from the installed, byte-identical runtime.
// A cumulative layer works even if a user skipped intermediate releases.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')
const {hash}=require('./lib/update.cjs')
const legacy='7f37d4b9a7d4645fd0c440aa3f20bdc55bf82eefd52c0e4e94e07522f1b079b8'
function layer(name){
  return name.startsWith('resources/app/')&&!/^resources\/app\/(?:node_modules\/|desktop\/(?:vendor\/|lucide\.min\.js$))/.test(name)
}
async function split(stage,target){
  const retained=[]
  let skipped=0,included=0
  async function walk(dir){
    const names=fs.readdirSync(dir).sort()
    for(const child of names){
      const p=path.join(dir,child),s=fs.lstatSync(p)
      if(s.isDirectory()){await walk(p);continue}
      if(!s.isFile())throw Error('Unexpected package entry')
      const name=path.relative(stage,p).replaceAll('\\','/')
      if(name==='SG Harness.exe')continue // Branded host version belongs to the full install.
      if(layer(name)){
        fs.mkdirSync(path.dirname(path.join(target,name)),{recursive:true})
        fs.copyFileSync(p,path.join(target,name))
        included++
      }else{
        retained.push(await hash(p)+'  '+name)
        skipped++
      }
    }
  }
  await walk(stage)
  const text=retained.join('\n')+'\n'
  const runtime=crypto.createHash('sha256').update(text).digest('hex')
  for(const folder of [stage,target])fs.writeFileSync(path.join(folder,'resources/runtime.sha256'),text)
  fs.copyFileSync(path.join(stage,'SG Harness.ico'),path.join(target,'SG Harness.ico'))
  console.log({included,skipped,runtime})
  return runtime
}
module.exports={split,layer,legacy}
