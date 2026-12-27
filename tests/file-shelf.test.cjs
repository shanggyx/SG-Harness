'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os')
const {createShelf}=require('../lib/file-shelf.cjs')
const {randomBytes}=require('node:crypto')
async function setup(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'shelf-unit-'))
 const dir=path.join(root,'整理范围'),vault=path.join(root,'profile')
 for(const p of [dir,vault])await fs.mkdir(p)
 const account={user:{id:'owner'},generation:1,root:vault,master:randomBytes(32)}
 const settings={pick:async()=>dir,blocked:()=>[vault],now:()=>Date.now()}
 const create=()=>{const handle=createShelf(settings);return (op,arg={})=>handle(account,{op,...arg})}
 const run=create()
 await fs.writeFile(path.join(dir,'说明.txt'),'保留的内容')
 await fs.writeFile(path.join(dir,'figure.png'),'test')
 for(const name of ['.hidden.txt','secret.txt','system.exe'])await fs.writeFile(path.join(dir,name),'skipped')
 const list=await run('pick')
 const plan=(mode='type')=>run('prepare',{token:list.token,ids:list.items.map(a=>a.id),mode})
 return {account,list,plan,dir,vault,settings,run,create}
}
test('directory picked by the user, not a renderer path, previews file types and undo after reopening',async()=>{
 const {run,create,plan,list,dir,vault}=await setup()
 assert.equal(list.skipped,3)
 assert.equal(list.items.length,2)
 const preview=await plan()
 const arg={token:preview.token,confirm:true,files:['system.exe']}
 assert.equal((await run('apply',arg)).count,2)
 assert.equal(await fs.readFile(path.join(dir,'文档','说明.txt'),'utf8'),'保留的内容')
 await assert.rejects(run('apply',arg))
 const reopened=create(),hist=await reopened('history')
 assert.equal(hist.length,1)
 assert(!(await fs.readFile(path.join(vault,'moves-owner.bin'))).includes(Buffer.from('说明.txt')))
 const rev=await reopened('undo',{id:hist[0].id})
 await reopened('apply',{token:rev.token,confirm:true})
 assert.equal(await fs.readFile(path.join(dir,'说明.txt'),'utf8'),'保留的内容')
 assert.equal(await fs.readFile(path.join(dir,'system.exe'),'utf8'),'skipped')
 assert.equal((await reopened('history')).length,0)
})
test('recoverable removal and stale undo cannot overwrite a new original',async()=>{
 const {run,create,plan,dir}=await setup(),preview=await plan('trash')
 const done=await run('apply',{token:preview.token,confirm:true})
 const reopened=create(),rev=await reopened('undo',{id:done.id})
 await fs.writeFile(path.join(dir,'说明.txt'),'replacement')
 await assert.rejects(reopened('apply',{token:rev.token,confirm:true}))
 assert.equal(await fs.readFile(path.join(dir,'说明.txt'),'utf8'),'replacement')
 assert.equal(await fs.readFile(path.join(dir,preview.items[0].bucket,'说明.txt'),'utf8'),'保留的内容')
})
test('reject stale preview, denied, cancelled, account switch, expiry and changed file',async()=>{
 const {run,plan,create,dir,settings,account}=await setup()
 const first=await plan(),yes=p=>run('apply',{token:p.token,confirm:true})
 await assert.rejects(run('apply',{token:first.token,confirm:false}))
 await run('cancel',{token:first.token});await assert.rejects(yes(first))
 const q=await plan()
 account.generation++;await assert.rejects(yes(q));account.generation--
 const z=await plan()
 await fs.appendFile(path.join(dir,'figure.png'),'altered')
 await assert.rejects(yes(z))
 assert.equal(await fs.readFile(path.join(dir,'说明.txt'),'utf8'),'保留的内容')
 let clock=1
 settings.now=()=>clock
 const other=create(),sel=await other('pick')
 clock+=310000
 await assert.rejects(other('prepare',{token:sel.token,ids:sel.items.map(row=>row.id),mode:'month'}))
})
test('collision and directory links never divert files',async()=>{
 const {run,plan,dir,vault,settings,create}=await setup()
 const preview=await plan()
 const sub=path.join(dir,'文档')
 await fs.symlink(vault,sub,'junction')
 await assert.rejects(run('apply',{token:preview.token,confirm:true}))
 await assert.rejects(fs.access(path.join(vault,'说明.txt')))
 settings.pick=async()=>vault
 await assert.rejects(create()('pick'))
})
test('second-move interruption restores first item and leaves no undo receipt',async()=>{
 const {dir,settings,create}=await setup()
 let calls=0
 settings.available=()=>++calls!==3
 const run=create(),list=await run('pick')
 const preview=await run('prepare',{token:list.token,ids:list.items.map(a=>a.id),mode:'ext'})
 await assert.rejects(run('apply',{token:preview.token,confirm:true}))
 assert.equal(calls,3)
 assert.equal(await fs.readFile(path.join(dir,'figure.png'),'utf8'),'test')
 assert.equal(await fs.readFile(path.join(dir,'说明.txt'),'utf8'),'保留的内容')
 assert.deepEqual(await run('history'),[])
})
