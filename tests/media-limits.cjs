'use strict'
// Explicit opt-in boundary test. Writes one encrypted asset at a time.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {Library,chunk,limit}=require('../lib/assets.cjs')
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sg-limits-'))
const lib=new Library({file:()=>path.join(dir,'test.sqlite'),master:require('node:crypto').randomBytes(32)})
async function test(){
  try{
    for(const [name,size,hex,mime] of [['sample.png',100*chunk,'89504e470d0a1a0a','image/png'],['sample.mp4',limit,'000000186674797069736f6d','video/mp4']]){
      const id=lib.begin({name,size}),block=Buffer.alloc(chunk,1)
      Buffer.from(hex,'hex').copy(block)
      for(let offset=0;offset<size;offset+=chunk){
        block.writeUInt32LE(offset,chunk-4)
        lib.append({id,offset,bytes:block})
      }
      const a=lib.finish(id)
      assert.equal(a.mime,mime)
      const response=lib.response(new Request('https://local.invalid',{headers:{range:'bytes='+(size-4)+'-'}}),id)
      assert.equal(response.status,206)
      assert.equal(Buffer.from(await response.arrayBuffer()).readUInt32LE(),size-chunk)
      lib.remove(id)
      console.log('PASS encrypted storage and final range',name,size)
    }
    assert.throws(()=>lib.begin({size:limit+1}))
  }finally{
    lib.close()
    fs.rmSync(dir,{recursive:true,force:true})
  }
}
test().catch(e=>{console.error(e);process.exitCode=1})
