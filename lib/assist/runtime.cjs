'use strict'
const path=require('node:path'),fs=require('node:fs')
const {spawn}=require('node:child_process')
const {StringDecoder}=require('node:string_decoder')
const win=process.platform==='win32'
function executable(name) {
  const suffix=win?'.exe':''
  let dirs=(process.env.PATH||'').split(path.delimiter).filter(d=>path.isAbsolute(d))
  if(name==='codex'&&win){
    const bin=path.join(process.env.LOCALAPPDATA||'','OpenAI','Codex','bin')
    try{dirs=dirs.concat(fs.readdirSync(bin).map(d=>path.join(bin,d)).sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs))}catch{}
  }
  return dirs.map(d=>path.join(d,name+suffix)).find(f=>fs.existsSync(f))
}
function processRun(bin,args,{cwd,signal,onLog,input='',timeout=90000,env=process.env}){
  return new Promise(resolve=>{
    let child,timed=false,error=''
    try{child=spawn(bin,args,{cwd,env,windowsHide:true,shell:false,stdio:'pipe'})}
    catch(e){return resolve({error:e.message})}
    function kill(){
      if(!child.pid||child.exitCode!==null)return
      if(win){
        const killer=spawn(path.join(process.env.SystemRoot,'System32','taskkill.exe'),['/pid',String(child.pid),'/t','/f'],{windowsHide:true,stdio:'ignore'})
        killer.on('error',()=>child.kill())
      }else child.kill('SIGKILL')
    }
    const timer=setTimeout(()=>{timed=true;kill()},timeout)
    signal.addEventListener('abort',kill,{once:true})
    if(signal.aborted)kill()
    for(const stream of [child.stdout,child.stderr]){
      const decoder=new StringDecoder('utf8')
      const send=part=>onLog(part,stream===child.stdout?'stdout':'stderr')
      stream.on('data',b=>send(decoder.write(b))).on('end',()=>send(decoder.end()))
    }
    child.stdin.on('error',()=>{})
    child.stdin.end(input)
    child.on('error',e=>error=e.message)
    child.on('close',code=>{
      clearTimeout(timer)
      signal.removeEventListener('abort',kill)
      resolve({code,error:timed?'执行超时，已请求结束进程树':error})
    })
  })
}
module.exports={executable,processRun}
