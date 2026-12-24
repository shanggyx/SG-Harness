'use strict'
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
module.exports=async({run,wait,win})=>{
  await wait("ready && session && !document.body.classList.contains('opening')")
  const root=await run('workspace')
  const submit=async text=>{await run("$('input').value="+JSON.stringify(text)+";update();$('send').click()");await wait('!running')}
  const pdf=path.join(root,'demo.pdf')
  fs.writeFileSync(pdf,'%PDF-1.7\n')
  await submit('帮我打开 demo.pdf')
  assert(await run("session.stats.local && session.items.at(-1).message.includes('默认应用') && session.items.at(-1).paths.length===1"))
  await run("window.refs=[];desk.listen(e=>{if(e.event==='smoke.copy')refs.push(e.data.text)});$('new').click()")
  await submit('帮我打开 missing.pdf')
  assert(await run("session.stats.local && !session.items.at(-1).paths.length"))
  for(const mode of ['recentMode','projectMode']){
    await run("$('"+mode+"').click();document.querySelector('.chatMore').click();document.querySelector('#chatMenu .copyRelative').click()")
    await wait("refs.at(-1)==='.#sg-harness-'+session.id")
    await run('refs.length=0')
  }
  await run("document.querySelector('.projectMore').click();document.querySelector('#chatMenu .copyRelative').click()")
  await wait("refs[0]==='.'")
  await run("document.querySelector('.projectMore').click();document.querySelector('#chatMenu .removeChat').click()")
  await wait("$('consent').open && $('detail').innerText.includes('2 条会话')")
  await run("$('yes').click()")
  await wait("!switchingChat && !historyRows.length && !$('consent').open")
  assert(fs.existsSync(pdf))
  console.log('PASS local PDF, relative paths in both modes, project deletion preserves disk')
  for(const id of ['navResize','activityResize']){
    const bounds=await run("$('activityPanel').hidden=false;(()=>{const n=$('"+id+"'),r=n.getBoundingClientRect();return {w:n.parentElement.offsetWidth,x:Math.round(r.x+r.width/2),y:Math.round(r.y+180)}})()")
    const {x,y,w}=bounds,delta=id==='navResize'?35:-35
    for(const [type,pos] of [['mouseMove',x],['mouseDown',x],['mouseMove',x+delta],['mouseUp',x+delta]]){
      win.webContents.sendInputEvent({type,x:pos,y,modifiers:type==='mouseMove'&&pos!==x?['leftButtonDown']:[],button:'left',clickCount:1})
      await new Promise(r=>setTimeout(r,130))
    }
    assert(await run("$('"+id+"').parentElement.offsetWidth>"+(w+12)),id)
    await run("$('"+id+"').dispatchEvent(new MouseEvent('dblclick'))")
  }
  console.log('PASS pointer drag for navigation and timeline')
  await run("$('activityPanel').hidden=true;openSettings('models');$('provider').value='api';setup();$('url').value='https://example.invalid/v1';$('model').value='sample';$('key').value='test-placeholder';$('apply').click()")
  await wait("!$('config').open && savedModels.length===1 && !conn.key")
  assert(await run("!JSON.stringify(savedModels).includes('test-placeholder') && !savedModel('api','https://other.invalid/v1')"))
  await run("openSettings('models');$('forgetModel').click()")
  await wait("$('consent').open")
  await run("$('yes').click()")
  await wait("!savedModels.length")
  await run("$('config').close()")
  console.log('PASS direct key save, origin binding, concealment and forget')
  await run("window.clipTest=(async()=>{const c=document.createElement('canvas');c.width=320;c.height=180;const ctx=c.getContext('2d'),stream=c.captureStream(12),rec=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'}),parts=[];rec.ondataavailable=e=>parts.push(e.data);const stop=new Promise(r=>rec.onstop=r);rec.start();for(let i=0;i<12;i++){ctx.fillStyle='#fef0dc';ctx.fillRect(0,0,320,180);await new Promise(r=>setTimeout(r,75))}rec.stop();await stop;stream.getTracks().forEach(t=>t.stop());await importAssets([new File(parts,'example.webm')]);const [item]=await prepareAssets(queuedAssets);return item.sample.startsWith('/9j/')})()")
  assert(await run('clipTest'))
  console.log('PASS encrypted WebM import and JPEG sampling')
  const received=[]
  const http=require('node:http').createServer((req,res)=>{
    let body=''
    req.setEncoding('utf8')
    req.on('data',s=>body+=s)
    req.on('end',()=>{
      received.push({body,auth:req.headers.authorization})
      const chunk={model:'test',choices:[{index:0,delta:{content:'OK'},finish_reason:'stop'}],usage:{prompt_tokens:8,completion_tokens:1,total_tokens:9}}
      res.writeHead(200,{'Content-Type':'text/event-stream'})
      res.end('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n')
    })
  })
  await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve))
  try{
    const url='http://127.0.0.1:'+http.address().port+'/v1'
    await run("call('account',{action:'add',provider:'api',model:'sample',family:'balanced',key:'local-test',name:'local-test',url:'"+url+"',cap:100000}).then(()=>true)")
    await run("conn={provider:'router'}; update()")
    await submit('不用工具，描述视频')
    assert(received[0]?.body.includes('data:image/jpeg;base64,')&&received[0].auth==='Bearer local-test')
    await run("importAssets([new File([new Uint8Array(100*1024*1024).fill(65)],'hundred.txt')]).then(()=>true)")
    await wait("queuedAssets.length===1 && queuedAssets[0].size===100*1024*1024")
    await submit('不用工具，只读取附件')
    assert(received[1]?.body.includes('AAAAAAAAA')&&received[1].body.length<80000)
    console.log('PASS router sent video frames and 100 MiB text excerpt to loopback model')
  }finally{http.closeAllConnections();http.close()}
}
