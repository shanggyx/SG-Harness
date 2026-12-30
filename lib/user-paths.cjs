'use strict'
const fs=require('node:fs'),path=require('node:path')
function location(name,local=process.env.LOCALAPPDATA){
  if(!local||!path.isAbsolute(local))throw Error('当前用户的本地目录不可用')
  const file=path.join(local,'PersonalAppPaths',name+'.path')
  if(!fs.lstatSync(file,{throwIfNoEntry:false})){
    if(fs.lstatSync(file+'.required',{throwIfNoEntry:false}))throw Error('请恢复原位置文件 '+file)
    return null
  }
  const [dir,expected,...extra]=fs.readFileSync(file,'utf8').trim().split(/\r?\n/)
  if(extra.length||!path.isAbsolute(dir)||!expected||fs.realpathSync.native(dir).toLowerCase()!==expected.toLowerCase())
    throw Error('原目录已改变，请检查 '+file)
  return dir
}
function diskPaths(app,local=process.env.LOCALAPPDATA){
  if(process.platform!=='win32')return {engine:'',reports:''}
  const saved=location('DiskReports',local)
  const reports=saved||path.join(local,app,'DiskReports')
  const tools=[process.env.ProgramFiles,process.env['ProgramFiles(x86)'],path.join(local,'Programs')]
    .filter(x=>x&&path.isAbsolute(x)).flatMap(x=>['WinDirStat-portable.exe','windirstat.exe'].map(file=>path.join(x,'WinDirStat',file)))
  let engine=''
  try{engine=location('WinDirStat',local)||tools.find(x=>fs.existsSync(x))||''}catch{}
  return {engine,reports,create:!saved}
}
module.exports={location,diskPaths}
