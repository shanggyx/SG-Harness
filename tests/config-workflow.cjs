'use strict'
const assert=require('node:assert/strict')
const fs=require('node:fs/promises'),path=require('node:path')
const {randomBytes}=require('node:crypto')
const {inspectLocal}=require('../lib/inspect.cjs')
const {edit,attest,change}=require('../lib/config-edits.cjs')
const {previewTargets,configIntent,localIntent}=require('../desktop/folders.js')
const {contextPlan}=require('../desktop/turns.js')
async function test(){
  const home=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'sg-workflow-'))
  const account={master:randomBytes(32),file:()=>path.join(home,'test.sqlite')}
  const options={roots:[home],appDirs:[home],workspace:home}
  const inspect=async request=>attest(account.master,await inspectLocal({...request,preview:true},options))
  let confirmations=0
  const opts={account,roots:[home],confirm:async detail=>{
    assert(detail.includes(home));confirmations++;return true
  }}
  try{
    const scenarios=[
      ['OBS','logo.png','obs-studio/basic/scenes/场景.json','能不能去掉 OBS 的这个logo配置，我不想每次打开都要显示 logo 不存在'],
      ['SynthPlayer','intro.wav','SynthPlayer/player.ini','去掉这个引用'],
      ['VLC','movie.srt','VLC/user.cfg','把 VLC 的 movie.srt 引用清空'],
      ['剪映','intro.mp4','剪映/draft.json','取消关联这条引用'],
      ['VSCode','banner.webp','Code/User/settings.json','清空 VS Code 里的 banner.webp 引用'],
      ['演示器','title.otf','演示器/player.conf','移除这个引用']
    ]
    for(const [scope,query,relative,command] of scenarios){
      const file=path.join(home,relative),ref=path.join(home,'原素材',query)
      const source=scope==='OBS'?{sources:[{name:'未命名',settings:{file:ref}}]}:{media:ref}
      const json=relative.endsWith('.json')
      const raw=json?'\uFEFF'+JSON.stringify(source,null,2):'; keep\r\ntrack="'+ref+'"  ; keep\r\n'
      await fs.mkdir(path.dirname(file),{recursive:true})
      await fs.writeFile(file,raw)
      const request=localIntent(scope+' 找不到 '+query)
      assert(request,scope)
      const result=await inspect(request)
      const row=result.rows[0]
      assert(row?.proof&&row.missing,JSON.stringify(result))
      const history=[{kind:'folder',...request,...result,hiddenTurn:true}]
      const action=configIntent(command,history)
      assert.equal(action?.scope,scope,command)
      assert.equal(action.query,query,command)
      assert.equal(action.mode,'clear')
      assert.equal(action.reason,'')
      const current=await inspect({...action,action:action.sourceAction,explain:true})
      assert.equal(current.rows[0].proof,row.proof)
      assert.equal(action.anchors.length,1)
      assert.deepEqual(previewTargets(current,action.anchors),current.rows)
      for(const diff of [{path:'other.json'},{digest:'different'},{reference:'other.png'},{candidate:true}]){
        assert.deepEqual(previewTargets({rows:[{...row,...diff}]},action.anchors),[])
      }
      const data={mode:'clear',row,permission:'default'}
      await assert.rejects(edit({...data,permission:'readonly'},opts),/权限/)
      await assert.rejects(edit({...data,row:{...row,reference:'different.png'}},opts),/未核实/)
      assert((await edit(data,{...opts,confirm:async()=>false})).cancelled)
      assert.equal(await fs.readFile(file,'utf8'),raw)
      const applied=await edit(data,opts)
      assert(applied.verified)
      const expected=json?raw.replace(JSON.stringify(ref),'""'):raw.replace(ref,'')
      assert.equal(await fs.readFile(file,'utf8'),expected)
      assert(!(await fs.readFile(account.file())).includes(Buffer.from(ref)))
      await assert.rejects(edit(data,opts),/已变化/)
      const undo={mode:'undo',id:applied.id,permission:'default'}
      await fs.appendFile(file,' ')
      await assert.rejects(edit(undo,opts),/已变化/)
      await fs.writeFile(file,expected)
      assert((await edit(undo,opts)).verified)
      assert.equal(await fs.readFile(file,'utf8'),raw)
      if(scope==='SynthPlayer'){
        const replacement=path.join(home,'new.wav')
        await fs.writeFile(replacement,'audio')
        assert.equal(configIntent('把这个引用换成新文件',history).mode,'replace')
        await edit({...data,mode:'replace'},{...opts,pick:async()=>replacement})
        assert((await fs.readFile(file,'utf8')).includes(replacement.replaceAll('\\','/')))
        assert.equal(await fs.readFile(replacement,'utf8'),'audio')
        await fs.writeFile(file,raw)
        await assert.rejects(edit(data,{...opts,confirm:async()=>{await fs.appendFile(file,'!');return true}}),/已变化/)
        assert.equal(await fs.readFile(file,'utf8'),raw+'!')
        await fs.writeFile(file,raw)
        const excluded=await inspect({...request,excludedPaths:[file]})
        assert(!excluded.rows.some(r=>r.proof))
        const picked=attest(account.master,await inspectLocal({...request,pickConfig:true},{...options,selectedFile:file}))
        assert(picked.singleFile&&!picked.rows[0].proof)
        for(const flag of ['singleFile','savedOnly','partial','historyOnly']){
          assert(configIntent(command,[{...history[0],[flag]:true}]).reason)
        }
        for(const q of ['别删掉这个引用','不要移除这个引用','怎么去掉这个引用','写个脚本替换这个引用','删除原文件','清空所有引用'])assert(!configIntent(q,history),q)
        assert(configIntent('去掉 VLC 的这个引用',history).reason)
        const chat={projectKey:'k',items:history,journal:[{user:'积分',assistant:'不相关'}, {user:'约束',assistant:'保留',keep:'pin'}]}
        const plan=contextPlan(chat,'k','这个路径应该如何处理')
        assert.equal(plan.messages.length,2)
        assert(plan.localSummary.assistant.includes('原路径缺失 1'))
        for(const text of [ref,home,'不相关',row.proof])assert(!JSON.stringify(plan.messages).includes(text))
        for(const [key,prompt] of [['x','这个路径如何处理'],['k','给我解积分'],['k','怎么处理 VLC 的配置']])assert(!contextPlan(chat,key,prompt).localSummary)
        assert(!contextPlan({...chat,noHistory:true},'k','这个路径如何处理').localSummary)
      }
    }
    assert.equal(confirmations,13)
    assert.equal(localIntent('能不能去掉 OBS 的这个logo配置，我不想每次打开都要显示 logo 不存在').query,'logo')
    assert.equal(localIntent('替换剪映配置里的 片头.mp4 引用').query,'片头.mp4')
    assert.equal(localIntent('替换剪映配置里的 片头.mp4 引用').scope,'剪映')
    assert.equal(localIntent('删除这个引用').action,'configEdit')
    assert(localIntent('删除这个引用').reason)
    assert(!localIntent('不要去掉 VLC 中的 intro.wav 引用'))
    assert(!localIntent('帮我把项目配置改成远程地址'))
    assert(!localIntent('写代码实现删除文件引用'))
    assert.throws(()=>change(Buffer.from('{"a":"x.png","b":"x.png"}'),'test.json','x.png',''),/唯一/)
    assert.throws(()=>change(Buffer.from('a=x.cmd'),'test.ini','x.cmd',''))
    assert.throws(()=>change(Buffer.from([0xff,0x80]),'test.ini','x.png',''),/编码/)
    console.log('PASS multi-app inspection, confirmation, edit, conflict, undo and context isolation',scenarios.length)
  }finally{await fs.rm(home,{recursive:true,force:true,maxRetries:4})}
}
test().catch(e=>{console.error(e);process.exitCode=1})
