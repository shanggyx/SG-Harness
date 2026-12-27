'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const path=require('node:path')
const fs=require('node:fs')
const {createIndex,readIndex}=require('../lib/disk-index.cjs')
const {createDiskAnalysis}=require('../lib/disk-analysis.cjs')
const header='"Name","Files","Folders","Logical Size","Physical Size","Attributes","Last Change","WinDirStat Attributes","Index"'
const root='E:\\'
function entry(p,files=0,folders=0,size=5,allocated=8,kind='08'){
 return `"${p}",${files},${folders},${size},${allocated},"A",2026-12-27T00:00:00Z,0x200000${kind},0x0012`
}
function index(rows, head=header) {
 const i=createIndex()
 i.add(head)
 for (const r of rows) i.add(r)
 i.finish()
 return i
}
test('目录已包含子项。占用空间、逻辑大小、中文和逗号、路径与筛选',()=>{
 const i=index([
   entry(root,2,1,17,24,'02'),entry(root+'相册',1,0,12,8,'04'),
   entry(root+'相册\\day,1.png',0,0,12,8),entry(root+'日志.txt',0,0,5,16)
 ],'\uFEFF'+header.replace('Name','名称'))
 assert.deepEqual(i.view().items.map(x=>x.name),['日志.txt','相册'])
 const v=i.view({mode:'size'})
 assert.equal(v.size,17)
 assert.equal(v.allocated,24)
 assert.equal(v.items.length,2)
 assert.equal(v.items[0].name,'相册')
 const child=i.view({id:v.items[0].id,filter:'DAY,1'})
 assert.equal(child.items.length,1)
 assert.equal(child.path,root+'相册')
 assert.equal(child.trail[0].id,0)
 assert.equal(child.items[0].name,'day,1.png')
 assert.equal(i.view({filter:'day,1'}).matched,0)
 assert.throws(()=>i.view({id:100}))
 assert.throws(()=>i.view({offset:-1}))
 assert.throws(()=>i.view({mode:'random'}))
})
test('分页和长文件名跨越多个数据块',()=>{
 const rows=[entry(root,8000,0,8000,8000,'02')]
 for(let n=0;n<8000;n++) rows.push(entry(root+'图'.repeat(90)+n+'.txt',0,0,1,1))
 const i=index(rows)
 const page=i.view({offset:7980})
 assert.equal(page.matched,8000)
 assert.equal(page.items.length,20)
 assert.equal(i.view({filter:'图7999.txt'}).items[0].name,'图'.repeat(90)+'7999.txt')
})
test('不会接收截断、缺失父级或包含网络、跳级、跨盘和伪造汇总的文件',()=>{
 assert.throws(()=>index([], '"name"'))
 assert.throws(()=>index([entry(root,1,0,0,0,'02')]))
 assert.throws(()=>index([entry('\\\\server\\share',0,0,0,0,'04')]))
 for(const p of ['F:\\secret','E:\\..\\secret','E:\\other\\secret','E:\\\\bad','E:\\a::extra','E:\\x\u202etest']){
  assert.throws(()=>index([entry(root,1,0,0,0,'02'),entry(p)]))
 }
 assert.throws(()=>index([entry(root,2,1,0,0,'02'),entry('E:\\folder',0,0,0,0,'04'),entry('E:\\folder\\inner'),entry('E:\\outer')]))
 assert.throws(()=>index([entry(root,1,0,1,1,'02'),entry('E:\\x',0,0,'9999999999999999')]))
})
test('处理 UTF-8、CRLF 和无尾换行的真实流，拒绝超长行',async t=>{
 const tmp=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'disk-index-test-'))
 const file=path.join(tmp,'case.csv')
 t.after(()=>{fs.unlinkSync(file);fs.rmdirSync(tmp)})
 fs.writeFileSync(file,[header,entry('G:\\目录',1,0,5,8,'04'),entry('G:\\目录\\🌿.txt')].join('\r\n'))
 const i=await readIndex(file)
 assert.equal(i.view().items[0].name,'🌿.txt')
 fs.writeFileSync(file,header+'\n'+'a'.repeat(70000))
 await assert.rejects(readIndex(file))
})
test('只接受系统选择结果，关闭或过期后没有可访问的任务',async()=>{
 const svc=createDiskAnalysis({window:()=>null,dialog:{showOpenDialog:async()=>({canceled:true})}})
 const call=msg=>svc.handle(msg,2,false)
 assert.deepEqual(await call({op:'begin',kind:'import',path:'E:\\x.csv'}),{cancelled:true})
 assert.deepEqual(await call({op:'begin',kind:'scan',path:root}),{cancelled:true})
 await assert.rejects(call({op:'begin',kind:'saved',name:'WinDirStat-E.csv'}))
 await assert.rejects(call({op:'status',key:'invalid'}))
 await assert.rejects(call({op:'delete'}))
 svc.stop()
})
