'use strict'
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),os=require('node:os')
const u=require('../lib/update.cjs')
;(async()=>{
  const {privateKey,publicKey}=crypto.generateKeyPairSync('ed25519')
  const bin=Buffer.from('test-only installer')
  const manifest=(over={})=>{
    const payload=JSON.stringify({product:'local.sg.harness',version:'3.8.10',bytes:bin.length,sha256:crypto.createHash('sha256').update(bin).digest('hex'),...over})
    return JSON.stringify({payload,signature:crypto.sign(null,Buffer.from(payload),privateKey).toString('base64')})
  }
  const v=require('../package.json').version
  assert.equal(require('../desktop/releases.js')[0].version,v)
  assert(u.newer('3.8.10','3.8.9'))
  assert.equal(u.verify(manifest(),'3.8.11',publicKey),null)
  assert.equal(u.verify(manifest(),'3.8.10',publicKey),null)
  assert.throws(()=>u.verify(manifest().replace('3.8.10','3.8.11'),v,publicKey))
  assert.throws(()=>u.verify(manifest({product:'other'}),v,publicKey))
  assert.throws(()=>u.verify(manifest({version:'../other'}),v,publicKey))
  const result=await u.online(async url=>{
    assert.equal(url,'https://github.com/shanggyx/SG-Harness/releases/latest/download/latest.json')
    return new Response(manifest())
  },'3.8.5',publicKey)
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'sg-test-'))
  const release=await u.download(async url=>{
    assert.equal(url,'https://github.com/shanggyx/SG-Harness/releases/download/v3.8.10/SG-Harness-Setup-3.8.10-x64.exe')
    return new Response(bin)
  },result,temp)
  assert.equal(await u.hash(release.setup),result.sha256)
  fs.appendFileSync(release.setup,'modified')
  await assert.rejects(u.launch(release,{}),/校验/)
  u.discard(release)
  await assert.rejects(u.download(async()=>new Response(Buffer.alloc(bin.length)),result,temp),/校验/)
  assert.deepEqual(fs.readdirSync(temp),[])
  // Failed TLS/HTTP handshakes create a file before the first body byte.
  const part=release.setup+'.part'
  let hits=0
  await assert.rejects(u.download(async()=>{
    hits++
    throw Error('network down')
  },result,temp),/network down/)
  assert.equal(hits,3)
  assert.equal(fs.statSync(part).size,0)
  const beforeFirst=new AbortController()
  await assert.rejects(u.download(async()=>{throw Error('unexpected request')},result,temp,
    ()=>beforeFirst.abort(),beforeFirst.signal),/暂停/)
  let restarted=0
  const empty=await u.download(async(url,{headers})=>{
    assert.equal(headers.Range,undefined)
    if(!restarted++)throw Error('network')
    return new Response(bin)
  },result,temp)
  assert.equal(restarted,2)
  assert.equal(await u.hash(empty.setup),result.sha256)
  u.discard(empty)
  // A server can ignore Range and then close the new response before writing.
  let replaced=0
  const retried=await u.download(async(url,{headers})=>{
    replaced++
    if(replaced===1)return new Response(bin.subarray(0,3))
    if(replaced===2){
      assert.equal(headers.Range,'bytes=3-')
      return new Response(new Uint8Array(0))
    }
    assert.equal(headers.Range,undefined)
    return new Response(bin)
  },{...result,standalone:true},temp)
  assert.equal(replaced,3)
  assert.equal(await u.hash(retried.setup),result.sha256)
  u.discard(retried)
  console.log('PASS zero-byte retries, early pause, full package fallback interrupted before first byte')
  const stop=new AbortController()
  await assert.rejects(u.download(async()=>new Response(bin.subarray(0,4)),result,temp,p=>{if(p>0)stop.abort()},stop.signal),/暂停/)
  const resumed=await u.download(async(url,options)=>{
    assert.equal(options.headers.Range,'bytes=4-')
    return new Response(bin.subarray(4),{status:206,headers:{'Content-Range':'bytes 4-'+(bin.length-1)+'/'+bin.length}})
  },result,temp)
  assert.equal(await u.hash(resumed.setup),result.sha256)
  u.discard(resumed)
  let tries=0
  const fallback=await u.download(async(url,options)=>{
    if(!tries++)return new Response(bin.subarray(0,3))
    assert.equal(options.headers.Range,'bytes=3-')
    return new Response(bin)
  },result,temp)
  assert.equal(await u.hash(fallback.setup),result.sha256)
  u.discard(fallback)
  let bad=0
  const fixed=await u.download(async(url,options)=>{
    if(!bad++)return new Response(bin.subarray(0,2))
    if(bad===2)return new Response(bin.subarray(2),{status:206,headers:{'Content-Range':'bytes 1-2/3'}})
    assert.equal(options.headers.Range,undefined)
    return new Response(bin)
  },result,temp)
  assert.equal(await u.hash(fixed.setup),result.sha256)
  u.discard(fixed)
  console.log('PASS pause/resume, range rejection and full download fallback')
  const {layer}=require('../delta.cjs')
  assert(layer('resources/app/desktop/turns.js'))
  assert(layer('resources/app/SGUpdate.exe'))
  // Run the packaged handoff code against inert fixture bytes. Never launch a process.
  const lib=path.join(temp,'lib'),helper=path.join(temp,'SGUpdate.exe')
  fs.mkdirSync(lib)
  fs.copyFileSync(require.resolve('../lib/update.cjs'),path.join(lib,'update.cjs'))
  fs.writeFileSync(helper,'test helper')
  const staged=require(path.join(lib,'update.cjs'))
  let next
  const app={getPath:key=>{assert.equal(key,'temp');return temp},relaunch:args=>{next=args}}
  const savedEnv={...process.env}
  try{
    const update={setup:helper,sha256:await u.hash(helper)}
    await staged.launch(update,app)
    assert.deepEqual(next,{execPath:path.join(temp,'sg-restart-'+update.sha256+'.exe'),args:[]})
    assert.equal(await u.hash(next.execPath),update.sha256)
    fs.truncateSync(next.execPath,0)
    await staged.launch(update,app)
    assert.equal(await u.hash(next.execPath),update.sha256)
    fs.appendFileSync(next.execPath,'modified')
    await assert.rejects(staged.launch(update,app),/更新助手校验失败/)
    fs.unlinkSync(next.execPath)
  }finally{
    for(const key of Object.keys(process.env).filter(k=>k.startsWith('SGH_'))){
      if(key in savedEnv)process.env[key]=savedEnv[key]
      else delete process.env[key]
    }
    fs.unlinkSync(helper);fs.unlinkSync(path.join(lib,'update.cjs'));fs.rmdirSync(lib)
  }
  console.log('PASS native relaunch target and cached helper integrity')
  for(const p of ['resources/python/python.exe','resources/app/desktop/vendor/marked.umd.js','resources/app/node_modules/koffi/index.cjs','SG Harness.exe'])assert(!layer(p))
  const dir=path.join(temp,'resources')
  fs.mkdirSync(dir)
  const host=path.join(temp,'host')
  fs.writeFileSync(host,bin)
  const file=path.join(dir,'runtime.sha256')
  fs.writeFileSync(file,result.sha256+'  host\n')
  const runtime=await u.hash(file)
  const offer=u.verify(manifest({runtime,full:{sha256:result.sha256,bytes:bin.length+10}}),"3.8.9",publicKey)
  assert((await u.choose(offer,dir)).incremental)
  assert((await u.choose(offer,dir,true)).standalone)
  fs.appendFileSync(host,'incompatible')
  assert((await u.choose(offer,dir)).standalone)
  fs.unlinkSync(host);fs.unlinkSync(file);fs.rmdirSync(dir)
  fs.rmdirSync(temp)
  console.log('PASS version, signature, rollback, product, release URL, tamper and cleanup')
})().catch(e=>{console.error(e);process.exitCode=1})
