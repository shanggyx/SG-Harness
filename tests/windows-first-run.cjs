'use strict'
// Exercise the real Chromium lockfile, which the ordinary --smoke mode bypasses.
const assert=require('node:assert/strict')
const path=require('node:path'),fs=require('node:fs'),os=require('node:os')
if(process.platform!=='win32')process.exit(0)
if(!process.versions.electron){
  const exe=require('electron')
  const env={...process.env}
  delete env.ELECTRON_RUN_AS_NODE
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'SG 首次启动 QA '))
  try{
    for(const phase of ['create','reopen']){
      const result=require('node:child_process').spawnSync(exe,[__filename,temp,phase],{
        windowsHide:true,timeout:60000,encoding:'utf8',
        env:{...env,LOCALAPPDATA:path.join(temp,'Local')}
      })
      if(result.error)throw result.error
      assert.equal(result.status,0,result.stderr)
      assert.match(result.stdout,/PASS storage with instance lock/)
    }
    console.log('PASS Windows first run and reopen under Chromium instance lock')
  }finally{fs.rmSync(temp,{recursive:true,force:true,maxRetries:4,retryDelay:200})}
}else{
  const {app}=require('electron')
  try{
    const root=process.argv.at(-2),phase=process.argv.at(-1)
    assert.equal(path.dirname(root),path.resolve(os.tmpdir()))
    assert(path.basename(root).startsWith('SG 首次启动 QA '))
    const storage=require('../lib/storage.cjs'),location=require('../lib/location.cjs')
    const legacy=path.join(root,'Roaming','Harness'),pointer=path.join(root,'Roaming','Harness.location.json')
    fs.mkdirSync(legacy,{recursive:true})
    app.setPath('userData',legacy)
    assert(app.requestSingleInstanceLock())
    assert(app.hasSingleInstanceLock())
    assert.equal(storage.defaultHome,path.join(root,'Local','SG Harness Data'))
    assert.throws(()=>storage.prepare(legacy,path.join(root,'unowned')),/正在使用数据/)
    const {home}=location.resolveLocation(pointer,legacy,storage.defaultHome,'python',{instanceRoot:app.getPath('userData')})
    const sentinel=path.join(home,'account.check')
    if(phase==='create'){
      location.save(pointer,home)
      fs.writeFileSync(sentinel,'existing data')
    }else assert.equal(fs.readFileSync(sentinel,'utf8'),'existing data')
    assert(!fs.existsSync(path.join(home,'lockfile')))
    console.log('PASS storage with instance lock')
    app.releaseSingleInstanceLock()
    app.exit(0)
  }catch(e){console.error(e);app.exit(1)}
}
