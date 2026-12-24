'use strict'
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path')
const {findFolders,directory}=require('../lib/folders.cjs')
const {folderIntent}=require('../desktop/folders.js')
;(async()=>{
  assert.deepEqual(folderIntent('帮我打开华为文件夹'),{query:'华为',open:true})
  assert.deepEqual(folderIntent('请打开“工作 文档”目录'),{query:'工作 文档',open:true})
  assert.equal(folderIntent('/finddir 华为').open,false)
  assert.equal(folderIntent('打开一个文件夹然后删除文件'),null)
  assert.equal(folderIntent('编写打开华为文件夹的代码'),null)
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'localFolders-'))
  const a=path.join(home,'面试','华为'),b=path.join(home,'文档','华为')
  try{
    const opts={roots:[home]}
    await fs.mkdir(a,{recursive:true})
    assert.deepEqual((await findFolders('华为',opts)).paths,[a])
    await fs.mkdir(b,{recursive:true})
    assert.equal((await findFolders('华为',opts)).paths.length,2)
    assert.deepEqual((await findFolders(a,opts)).paths,[a])
    assert.deepEqual((await findFolders('面试/华为',opts)).paths,[a])
    assert.equal((await findFolders('不存在',opts)).paths.length,0)
    assert.equal(await directory(path.dirname(home),opts.roots),null)
    await assert.rejects(findFolders('../other',opts))
    await fs.mkdir(path.join(home,'华为资料'))
    assert.equal((await findFolders('为资',opts)).approx,true)
  }finally{
    await fs.rmdir(a);await fs.rmdir(b)
    for(const f of ['面试','文档','华为资料'])await fs.rmdir(path.join(home,f)).catch(e=>{if(e.code!=='ENOENT')throw e})
    await fs.rmdir(home)
  }
  console.log('Local folder intents and matching passed')
})().catch(e=>{console.error(e);process.exitCode=1})
