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
  fs.rmdirSync(temp)
  console.log('PASS version, signature, rollback, product, release URL, tamper and cleanup')
})().catch(e=>{console.error(e);process.exitCode=1})
