'use strict'
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const api=require('./api-providers.cjs')
const windows=process.platform==='win32'
const definitions={
  codex:['Codex CLI','codex'],
  cursor:['Cursor CLI','cursor-agent','agent'],
  gemini:['Gemini CLI','gemini'],
  agy:['Antigravity CLI','agy']
}
const ids=[...Object.keys(definitions),...api.ids]
function resolveCLI(id,executable){
  const label=definitions[id]
  const override=process.env['PROBE_'+id.toUpperCase()+'_BIN']
  if(override){
    if(!path.isAbsolute(override)||!fs.existsSync(override))return
    if(id!=='codex'&&/\.[cm]?js$/i.test(override))return nodeScript(override,executable)
    if(!windows||/\.exe$/i.test(override))return [override]
    return
  }
  if(windows&&process.env.LOCALAPPDATA){
    const clients=path.join(process.env.LOCALAPPDATA,'Probe','clients')
    if(id==='cursor'){
      const files=['node.exe','index.js'].map(f=>path.join(clients,'cursor',f))
      if(files.every(f=>fs.existsSync(f)))return files
    }
    if(id==='gemini'){
      const file=path.join(clients,'gemini-deps','@google','gemini-cli','bundle','gemini.js')
      if(fs.existsSync(file)&&executable('node'))return nodeScript(file,executable)
    }
  }
  for(const name of label.slice(1)){
    const bin=executable(name)
    if(bin)return [bin]
  }
  if(id==='gemini'&&windows){
    for(const dir of (process.env.PATH||'').split(path.delimiter)){
      if(!path.isAbsolute(dir))continue
      for(const rel of ['bundle/gemini.js','dist/index.js']){
        const script=path.join(dir,'node_modules','@google','gemini-cli',rel)
        if(fs.existsSync(script))return nodeScript(script,executable)
      }
    }
  }
}
function nodeScript(script,executable){
  const bin=executable('node')
  if(bin)return [bin,script]
}
function describe(id,executable){
  if(!ids.includes(id))throw Error('不支持的执行器，请重新选择')
  if(api.ids.includes(id))return api.describe(id)
  return {id,label:definitions[id][0],ready:!!resolveCLI(id,executable),model:'客户端设置',env:'PROBE_'+id.toUpperCase()+'_BIN'}
}
function clientEnv(id){
  const env={...process.env}
  for(const name of Object.keys(env)){
    const allowed={OPENAI_API_KEY:'codex',CURSOR_API_KEY:'cursor',GEMINI_API_KEY:'gemini',GOOGLE_API_KEY:'gemini',DEEPSEEK_API_KEY:'deepseek-api'}
    if(/_API_KEY$/i.test(name)&&allowed[name.toUpperCase()]!==id)delete env[name]
  }
  return env
}
async function request(id,prompt,signal,executable,processRun){
  if(api.ids.includes(id))return api.request(id,prompt,{signal})
  const cli=resolveCLI(id,executable)
  if(!cli)throw Error('找不到 '+definitions[id][0])
  const args={
    codex:['exec','--ephemeral','--skip-git-repo-check','--sandbox','read-only','--color','never','-'],
    // Cursor's native sandbox flag is macOS/Linux only. Keep Windows client policy and read-only ask mode.
    cursor:['--print','--mode','ask',...(windows?[]:['--sandbox','enabled']),'--trust','--output-format','text'],
    gemini:['--approval-mode','plan','--admin-policy',path.join(__dirname,'no-tools.toml'),'--skip-trust','--output-format','text','-p','Read the request from stdin. Return JSON only.'],
    agy:['--mode','plan','--sandbox','--disable-slash-commands','--input-format','stream-json','--output-format','stream-json','--print=']
  }[id]
  if(!args)throw Error('执行器无效')
  const input=id==='agy'?JSON.stringify({event:'user',message:{content:prompt}})+'\n':prompt
  let text='',diagnostic=''
  let temp=os.tmpdir()
  if(windows&&process.versions.electron&&process.type==='browser'){
    temp=path.join(require('electron').app.getPath('userData'),'Temp')
    fs.mkdirSync(temp,{recursive:true})
    if(fs.lstatSync(temp).isSymbolicLink())throw Error('排查临时目录不能是链接或联接目录')
  }
  const cwd=fs.mkdtempSync(path.join(temp,'probe-review-'))
  try{
    // Trust applies only to this invocation in a new, empty directory, never the user's project.
    if(fs.lstatSync(cwd).isSymbolicLink()||fs.readdirSync(cwd).length)throw Error('排查目录必须为空')
    const r=await processRun(cli[0],[...cli.slice(1),...args],{input,cwd,signal,timeout:240000,env:clientEnv(id),
      onLog:(s,channel)=>{if(channel==='stdout')text=(text+s).slice(-524288);else diagnostic=(diagnostic+s).slice(-2048)}})
    signal.throwIfAborted()
    if(r.error||r.code!==0){
      const msg=/quota|rate limit|capacity|429/i.test(diagnostic)?'额度或容量不足':/trust required|not trusted|not running in a trusted/i.test(diagnostic)?'客户端拒绝隔离目录':/login|auth|sign in|credential/i.test(diagnostic)?'请检查登录状态':'请检查客户端状态与参数'
      throw Error(definitions[id][0]+' 未完成，'+(r.error||msg+'，退出码 '+r.code))
    }
    if(id==='agy'){
      let final
      for(const line of text.split('\n')){
        try{const j=JSON.parse(line);if(j.event==='result')final=j.result}catch{}
      }
      if(final?.status!=='SUCCESS'||!final.response)throw Error('Antigravity 未完成，检查登录与可用额度')
      const u=final.usage||{}
      return {text:final.response,model:final.model,usage:{input_tokens:u.input_tokens,cached_input_tokens:u.cache_read_tokens,output_tokens:u.output_tokens}}
    }
    return {text}
  }finally{try{fs.rmdirSync(cwd)}catch{}}
}
module.exports={ids,describe,resolveCLI,clientEnv,request}
