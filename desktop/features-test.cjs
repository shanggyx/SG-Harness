'use strict'
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
module.exports=async({run,wait,win})=>{
  await wait("ready && session && !document.body.classList.contains('opening')")
  const root=await run('workspace')
  const submit=async text=>{await run("$('input').value="+JSON.stringify(text)+";update();$('send').click()");await wait('!running && !window.uploading')}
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
    await run("call('accounts').then(v=>call('account',{action:'audio',id:Object.values(v.rows).find(x=>x.name==='local-test').id})).then(()=>true)")
    // A silent PCM fixture verifies containers and transport, without using a microphone.
    await run("(async()=>{const data=new Uint8Array(32044),v=new DataView(data.buffer);data.set(new TextEncoder().encode('RIFF....WAVEfmt '));data.set(new TextEncoder().encode('data'),36);for(const [i,n] of [[4,32036],[16,16],[20,65537],[24,16000],[28,32000],[32,1048578],[40,32000]])v.setUint32(i,n,true);await importAssets([new File([data],'silence.wav'),...Array.from({length:8},(_,i)=>new File(['part-'+i],i+'.txt'))]);await importAssets([new File(['overflow'],'extra.txt')]);return true})()")
    assert.equal(await run("queuedAssets.length"),9)
    assert(await run("prepareAssets(queuedAssets).then(x=>x[0].audio.content.startsWith('UklGR'))"))
    await submit('不用工具，查看本轮声音和文件')
    const sound=JSON.parse(received.at(-1).body).messages.at(-1).content
    assert(Array.isArray(sound)&&sound[0].text.includes('part-7')&&!sound[0].text.includes('overflow'))
    assert.equal(sound.at(-1).type,'input_audio')
    assert.equal(Buffer.from(sound.at(-1).input_audio.data,'base64').length,32044)
    console.log('PASS ninth attachment, rejected tenth and WAV audio request')
    await run("(async()=>{const ctx=new AudioContext(),dst=ctx.createMediaStreamDestination(),c=document.createElement('canvas'),g=c.getContext('2d'),stream=c.captureStream(12);stream.addTrack(dst.stream.getAudioTracks()[0]);const rec=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8,opus'}),parts=[];rec.ondataavailable=e=>parts.push(e.data);const stop=new Promise(r=>rec.onstop=r);const zeros=ctx.createBufferSource();zeros.buffer=ctx.createBuffer(1,ctx.sampleRate,ctx.sampleRate);zeros.loop=true;zeros.connect(dst);await ctx.resume();zeros.start();rec.start();for(let i=0;i<12;i++){g.fillStyle=i%2?'#ccc':'#999';g.fillRect(0,0,50,50);await new Promise(r=>setTimeout(r,80))}rec.stop();await stop;stream.getTracks().forEach(t=>t.stop());await ctx.close();if(parts.reduce((n,p)=>n+p.size,0)<128)throw Error('missing video packets');await importAssets([new File(parts,'sound.webm')]);return true})()")
    assert(await run("prepareAssets(queuedAssets).then(x=>!!x[0].sample&&!!x[0].audio)"))
    assert(await run("prepareAssets([{...queuedAssets[0],mute:true}]).then(x=>!!x[0].sample&&!x[0].audio)"))
    await submit('不用工具，检查本轮视频和声音')
    const movie=JSON.parse(received.at(-1).body).messages.at(-1).content
    assert.deepEqual(movie.map(p=>p.type),['text','image_url','input_audio'])
    console.log('PASS VP8+Opus video as one attachment, optional mute and combined image/audio request')
    const zip=require('node:child_process').execFileSync(process.env.HARNESS_PYTHON||'python',['-B','-c',"import io,zipfile,base64; b=io.BytesIO();z=zipfile.ZipFile(b,'w');z.writestr('inside.txt','ZIP-OK');z.close();print(base64.b64encode(b.getvalue()).decode())"]).toString().trim()
    await run("importAssets([1,2].map(i=>new File([new Uint8Array(51*1024*1024),Uint8Array.fromBase64('"+zip+"')],i+'.zip'))).then(()=>true)")
    await submit('不用工具，查看这两个压缩包')
    assert.equal(received.at(-1).body.split('ZIP-OK').length-1,2)
    console.log('PASS two 51 MiB ZIP inputs in a single message')
    const wave=await run("(async()=>{const size=32000*240,data=new Uint8Array(44+size),v=new DataView(data.buffer);data.set(new TextEncoder().encode('RIFF....WAVEfmt '));data.set(new TextEncoder().encode('data'),36);for(const [i,n] of [[4,36+size],[16,16],[20,65537],[24,16000],[28,32000],[32,1048578],[40,size]])v.setUint32(i,n,true);await importAssets([new File([data],'long.wav')]);const [{audio}]=await prepareAssets(queuedAssets);resetAssets();return [audio.ranges,Uint8Array.fromBase64(audio.content).length]})()")
    assert.deepEqual(wave,[[[0,60],[90,150],[180,240]],5760044])
    console.log('PASS four-minute track, three timestamped extracts')
    let pdfBody='%PDF-1.4\n',offsets=[]
    const stream='BT /F1 12 Tf 20 100 Td (SG-PDF-OK) Tj ET'
    for(const body of ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Length '+stream.length+' >>\nstream\n'+stream+'\nendstream']){
      offsets.push(pdfBody.length)
      pdfBody+=offsets.length+' 0 obj\n'+body+'\nendobj\n'
    }
    const padding=100*1024*1024-pdfBody.length-512
    const end='\nxref\n0 6\n0000000000 65535 f \n'+offsets.map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+(pdfBody.length+padding+1)+'\n%%EOF\n'
    assert(await run("(async()=>{await importAssets([new File(["+JSON.stringify(pdfBody)+",new Uint8Array("+padding+").fill(32),"+JSON.stringify(end.padEnd(512))+ "],'large.pdf')]);const [part]=await prepareAssets(queuedAssets);return part.text.includes('SG-PDF-OK')})()"))
    console.log('PASS 100 MiB PDF text extraction')
  }finally{http.closeAllConnections();http.close()}
}
