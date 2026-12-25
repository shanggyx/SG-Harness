'use strict'
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto')
async function hash(file){
  const h=crypto.createHash('sha256')
  for await(const part of fs.createReadStream(file))h.update(part)
  return h.digest('hex')
}
function versionParts(version){
  if(typeof version!=='string'||!/^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){2}$/.test(version))throw Error('无效的更新版本')
  return version.split('.').map(Number)
}
function newer(next,current){
  const a=versionParts(next),b=versionParts(current)
  for(let i=0;i<3;i++)if(a[i]!==b[i])return a[i]>b[i]
  return false
}
function filename(version,full){return 'SG-Harness-'+(full?'Full':'Setup')+'-'+version+'-x64.exe'}
function verify(text,current,pin){
  const {payload,signature}=JSON.parse(text)
  if(typeof payload!=='string'||typeof signature!=='string'||!crypto.verify(null,Buffer.from(payload),pin,Buffer.from(signature,'base64')))throw Error('更新清单签名无效')
  const {product,version,bytes,sha256,runtime,full}=JSON.parse(payload)
  if(product!=='local.sg.harness'||!Number.isSafeInteger(bytes)||bytes<=0||bytes>1024**3||typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256))throw Error('更新包信息无效')
  if(!newer(version,current))return null
  if(full||runtime){
    const valid=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
    if(!valid(runtime)||!valid(full?.sha256)||!Number.isSafeInteger(full.bytes)||full.bytes<=bytes||full.bytes>1024**3)throw Error('完整安装信息无效')
    return {version,bytes,sha256,runtime,full}
  }
  return {version,bytes,sha256}
}
async function choose(offer,dir,forceFull=false){
  if(!offer?.full)return offer
  if(!forceFull){
    try{
      const index=path.join(dir,'runtime.sha256')
      if(await hash(index)===offer.runtime){
        const list=fs.readFileSync(index,'utf8').trim().split('\n')
        let indexNext=0
        await Promise.all(Array.from({length:4},async()=>{
          while(indexNext<list.length){
            const entry=list[indexNext++]
          const name=entry.slice(66)
          if(!name||name.includes('..')||path.isAbsolute(name)||name.includes(':'))throw Error('更新清单路径异常')
          if(await hash(path.join(dir,'..',name))!==entry.slice(0,64))throw Error('本机运行环境已变化')
          }
        }))
        return {...offer,incremental:true}
      }
    }catch{/* A changed runtime needs the standalone installer. */}
  }
  return {version:offer.version,bytes:offer.full.bytes,sha256:offer.full.sha256,standalone:true}
}
const releases='https://github.com/shanggyx/SG-Harness/releases/'
async function receive(fetch,url,limit,timeout,write,signal,offset=0,restart){
  const controller=new AbortController()
  const abort=()=>controller.abort()
  signal?.throwIfAborted()
  signal?.addEventListener('abort',abort,{once:true})
  const timer=setTimeout(()=>controller.abort(),timeout)
  try{
    const headers=offset?{Range:'bytes='+offset+'-'}:{}
    const response=await fetch(url,{credentials:'omit',cache:'no-store',headers,signal:controller.signal})
    if(!response.body)throw Error('GitHub HTTP '+response.status)
    let size=offset
    if(offset&&response.status===206){
      const expected='bytes '+offset+'-'+(limit-1)+'/'+limit
      if(response.headers.get('content-range')!==expected)throw Error('下载范围不匹配')
    }else if(response.status===200){
      if(offset){await restart();size=0}
    }else throw Error('GitHub HTTP '+response.status)
    if(Number(response.headers.get('content-length'))>limit-size)throw Error('更新文件超出大小限制')
    for await(const chunk of response.body){
      signal?.throwIfAborted()
      timer.refresh()
      size+=chunk.byteLength
      if(size>limit)throw Error('更新文件超出大小限制')
      await write(chunk,size)
    }
    return size
  }finally{
    signal?.removeEventListener('abort',abort)
    clearTimeout(timer)
    controller.abort()
  }
}
async function online(fetch,current,pin=fs.readFileSync(path.join(__dirname,'publisher.pem'))){
  const chunks=[]
  try{
    await receive(fetch,releases+'latest/download/latest.json',16384,25000,part=>chunks.push(part))
  }catch(error){
    if(/network|fetch|ERR_|aborted/i.test(error.message)){
      chunks.length=0
      await receive(fetch,releases+'latest/download/latest.json',16384,25000,part=>chunks.push(part))
    }else throw error
  }
  return verify(Buffer.concat(chunks).toString('utf8'),current,pin)
}
// Resume only a signed, identical asset. A partial file is never executable.
async function download(fetch,release,temp,progress=()=>{},signal){
  const {version,bytes,sha256}=release
  versionParts(version)
  if(!/^[a-f0-9]{64}$/.test(sha256))throw Error('更新包标识异常')
  const file=filename(version,release.standalone),url=releases+'download/v'+version+'/'+file
  const folder=path.join(temp,'sg-harness-update-'+sha256)
  fs.mkdirSync(folder,{recursive:true,mode:0o700})
  if(fs.lstatSync(folder).isSymbolicLink())throw Error('更新缓存目录异常')
  const setup=path.join(folder,file),partial=setup+'.part'
  const stat=p=>{
    if(!fs.existsSync(p))return 0
    const st=fs.lstatSync(p)
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)throw Error('更新缓存文件异常')
    return st.size
  }
  const result={...release,setup,temporary:true}
  if(stat(setup)===bytes&&await hash(setup)===sha256)return result
  if(fs.existsSync(setup))fs.unlinkSync(setup)
  let percent=-1
  function report(n){
    const value=Math.floor(n*100/bytes)
    if(value!==percent)progress(percent=value)
  }
  for(let attempt=0;;attempt++){
    signal?.throwIfAborted()
    const offset=stat(partial)
    if(offset>bytes){fs.unlinkSync(partial);continue}
    try{
      if(offset<bytes){
        const out=await fs.promises.open(partial,offset?'r+':'wx',0o600)
        try{
          report(offset)
          await receive(fetch,url,bytes,90000,async(part,n)=>{
            for(let done=0;done<part.byteLength;){
              const {bytesWritten}=await out.write(part,done,part.byteLength-done,n-part.byteLength+done)
              if(!bytesWritten)throw Error('无法写入更新包')
              done+=bytesWritten
            }
            report(n)
          },signal,offset,async()=>{await out.truncate(0);report(0)})
          await out.sync()
        }finally{await out.close()}
      }
      signal?.throwIfAborted()
      if(stat(partial)!==bytes)throw Error('下载中断')
      if(await hash(partial)!==sha256){
        discard({temporary:true,setup:partial})
        if(offset&&attempt<2){fs.mkdirSync(folder,{recursive:true,mode:0o700});continue}
        throw Error('更新包校验失败，请重试')
      }
      signal?.throwIfAborted()
      await fs.promises.rename(partial,setup)
      return result
    }catch(error){
      if(signal?.aborted)throw Error('下载已暂停，再次下载将从断点继续')
      if(/校验失败|缓存文件异常/.test(error.message))throw error
      if(/范围不匹配|超出大小限制|HTTP 416/.test(error.message)&&fs.existsSync(partial))fs.unlinkSync(partial)
      if(attempt>=2)throw Error(error.message+(stat(partial)?'，已保留进度，再次下载可续传':''))
      await new Promise(resolve=>setTimeout(resolve,300*(attempt+1)))
    }
  }
}
function discard(release){
  if(!release?.temporary)return
  try{fs.unlinkSync(release.setup)}catch{}
  try{fs.rmdirSync(path.dirname(release.setup))}catch{}
}
function schedule(check,clock=Date.now){
  let next=0,busy=false
  return async()=>{
    if(busy||clock()<next)return
    busy=true
    try{
      await check()
      next=clock()+12*3600000
    }catch{
      next=clock()+30*60000
    }finally{busy=false}
  }
}
// Hold a non-writable file handle while hashing and starting setup. No renderer input
// is interpolated into PowerShell. Electron relaunch waits for the old process to exit.
const helper=String.raw`
$ErrorActionPreference='Stop'
$stream=$null
$log=Join-Path $env:LOCALAPPDATA 'SG-Harness-update.log'
try {
  Set-Content -LiteralPath $log -Value 'Starting update' -Encoding UTF8
  $stream=[IO.File]::Open($env:SGH_SETUP,'Open','Read','Read')
  $sha=[Security.Cryptography.SHA256]::Create()
  $actual=[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','')
  if($actual -ne $env:SGH_HASH){throw '安装包校验失败'}
  Add-Content -LiteralPath $log -Value 'Verified installer'
  $flags='/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOCLOSEAPPLICATIONS /LOG="'+$log+'.setup"'
  $p=Start-Process -FilePath $env:SGH_SETUP -ArgumentList $flags -WindowStyle Hidden -PassThru
  # Setup now launches the updated app. Wait only for Setup, never its descendants.
  $p.WaitForExit()
  Add-Content -LiteralPath $log -Value ('Installer exit '+$p.ExitCode)
  if($p.ExitCode -ne 0){throw '安装未完成'}
} catch {
  Add-Content -LiteralPath $log -Value $_.Exception.Message
  Add-Type -AssemblyName PresentationFramework
  [void][Windows.MessageBox]::Show('更新失败，请关闭SG Harness后重试。'+$_.Exception.Message,'SG Harness')
  exit 1
} finally {
  if($sha){$sha.Dispose()}
  if($stream){$stream.Dispose()}
  if($env:SGH_TEMP -eq '1'){
    try {
      [IO.File]::Delete($env:SGH_SETUP)
      [IO.Directory]::Delete([IO.Path]::GetDirectoryName($env:SGH_SETUP),$false)
    } catch {}
  }
}
if($env:SGH_RESTART -eq '1'){
  $exe=$env:SGH_EXE
  $dir=[IO.Path]::GetDirectoryName($exe)
  $name=[IO.Path]::GetFileNameWithoutExtension($exe)
  $session=(Get-Process -Id $PID).SessionId
  function Write-RestartLog([string]$line){
    Add-Content -LiteralPath $log -Value $line -ErrorAction SilentlyContinue
  }
  function Test-SGHWindow {
    foreach($process in (Get-Process -Name $name -ErrorAction SilentlyContinue)){
      try{
        if($process.SessionId -eq $session -and $process.Path -eq $exe -and $process.MainWindowHandle -ne [IntPtr]::Zero){return $true}
      }catch{}
    }
    return $false
  }
  foreach($key in 'SGH_SETUP','SGH_HASH','SGH_TEMP','SGH_EXE','SGH_RESTART','SGH_RESTART_V2','SGH_WAIT_WINDOW'){
    [Environment]::SetEnvironmentVariable($key,$null,'Process')
  }
  # Give Setup's launch time to create its window, including on slower disks.
  for($i=0;$i -lt 40;$i++){
    if(Test-SGHWindow){
      Write-RestartLog 'Updated window visible after Setup launch'
      exit 0
    }
    Start-Sleep -Milliseconds 250
  }
  for($attempt=1;$attempt -le 2;$attempt++){
    try{
      if(!(Test-SGHWindow)){
        Write-RestartLog ('Opening updated app, attempt '+$attempt)
        $started=Start-Process -FilePath $exe -WorkingDirectory $dir -ArgumentList '--sg-after-update' -WindowStyle Normal -PassThru
        Write-RestartLog ('Started process '+$started.Id)
      }
      for($i=0;$i -lt 60;$i++){
        if(Test-SGHWindow){
          Write-RestartLog 'Updated window visible'
          exit 0
        }
        Start-Sleep -Milliseconds 250
      }
      Write-RestartLog 'No visible window within 15 seconds'
    }catch{
      Write-RestartLog ('Restart error: '+$_.Exception.Message)
      Start-Sleep -Seconds 1
    }
  }
  Write-RestartLog 'Update installed, automatic restart not confirmed'
  Add-Type -AssemblyName PresentationFramework
  [void][Windows.MessageBox]::Show('更新已安装，但未检测到SG Harness窗口。请从开始菜单打开SG Harness。','SG Harness')
}
`
async function launch(release,app,restart=true,issue=()=>{}){
  if(await hash(release.setup)!==release.sha256)throw Error('更新包校验失败，请重新发布')
  // Use Electron's native relauncher. Ordinary child processes may terminate
  // with their parent on Windows even after reporting successful startup.
  issue()
  Object.assign(process.env,{SGH_SETUP:release.setup,SGH_HASH:release.sha256,
    SGH_TEMP:release.temporary?'1':'0',SGH_EXE:process.execPath,SGH_WAIT_WINDOW:'1',SGH_RESTART_V2:'1',SGH_RESTART:restart?'1':'0'})
  app.relaunch({
    execPath:path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    args:['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',helper]
  })
}
module.exports={choose,hash,newer,launch,online,download,discard,schedule,verify}
