'use strict'
const assert=require('node:assert/strict')
const {parseGoal,commandMatches}=require('../desktop/commands.js')
const {Library}=require('../lib/assets.cjs')
const clip=require('../lib/clipboard.cjs')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
async function test(){
  const expected=["/goal","/context","/compact","/review","/整理","/移除","/search","/files","/memory","/docker","/ls","/refs","/open","/read","/find","/finddir","/locate","/diff","/verify","/run"]
  assert.deepEqual(commandMatches('/').map(row=>row[0]),expected)
  assert.equal(commandMatches('/ver')[0][0],'/verify')
  for(const name of ['/整理','/移除','/review','/search'])assert.equal(commandMatches(name)[0][0],name)
  for(const name of ['/refs','/ls'])assert.equal(commandMatches(name)[0][0],name)
  assert.deepEqual(commandMatches('/find').map(x=>x[0]),['/find','/finddir'])
  assert.equal(commandMatches('/do')[0][0],'/docker')
  assert.equal(commandMatches('/me')[0][0],'/memory')
  assert.deepEqual(commandMatches('/co').map(x=>x[0]),['/context','/compact'])
  assert.equal(commandMatches('/goal').length,5)
  assert.deepEqual(commandMatches('check /goal'),[])
  assert.deepEqual(parseGoal('/goal --rounds 200 写测试'),{action:'create',rounds:200,text:'写测试'})
  assert.equal(parseGoal('/goal resume').rounds,8)
  assert.equal(parseGoal('/goal pause').action,'pause')
  for(const command of ['/goal --rounds 0 x','/goal --rounds 1001 x','/goal --rounds bad x','/goal resume x'])assert.throws(()=>parseGoal(command))
  if(process.platform==='win32'){
    const folder=fs.mkdtempSync(path.join(os.tmpdir(),'sg-clip-'))
    const library=new Library({file:()=>path.join(folder,'clip.sqlite'),master:Buffer.alloc(32,11)})
    try{
      const paths=['测试文件.txt','工程 数据.zip'].map(n=>path.join(folder,n))
      fs.writeFileSync(paths[0],'hello')
      fs.writeFileSync(paths[1],Buffer.concat([Buffer.from('PK\x03\x04'),Buffer.alloc(1024*1024,3)]))
      // Exercise the Windows shell format without replacing the system clipboard.
      const drop=clip.dropHandle(paths)
      try{assert.deepEqual(clip.paths(drop),paths)}finally{clip.api().free(drop)}
      await assert.rejects(clip.importFiles(library,paths,1))
      await assert.rejects(clip.importFiles(library,[paths[0],folder],2))
      assert.equal(library.list().length,0)
      const png=fs.readFileSync(path.join(__dirname,'../desktop/icon.png'))
      const nine=Array(9).fill(paths[0])
      assert.equal((await clip.importFiles(library,nine,9)).length,9)
      await assert.rejects(clip.importFiles(library,[...nine,png],10),/最多 9/)
      const data=await clip.importFiles(library,[...paths,png],8)
      assert.equal(data[1].mime,'application/zip')
      assert.equal(data[2].mime,'image/png')
      assert.deepEqual(Buffer.concat([...library.read(data[1])]),fs.readFileSync(paths[1]))
      assert.deepEqual(Buffer.concat([...library.read(data[2])]),png)
    }finally{library.close();fs.rmSync(folder,{recursive:true,force:true})}
  }
  console.log('PASS slash completion, goal limits, Windows shell file list and encrypted file/image ingestion')
}
test().catch(e=>{console.error(e);process.exitCode=1})
