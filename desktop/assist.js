'use strict'
// No outbound model request until the dedicated button is pressed.
;(()=>{
  const sg=!!window.desk
  const rpc=(action,data)=>sg?window.desk.call(action,data):call(action,data)
  const priorities={
    ideas:['gemini','gemini-api','agy'],review:['cursor','gpt-api','codex'],
    build:['codex','gpt-api','cursor'],small:['deepseek-api','cursor','gemini'],
    t3:['codex','cursor','gpt-api'],library:['gemini','gemini-api','agy'],
    api:['deepseek-api','gpt-api','gemini-api'],desktop:['cursor','codex']
  }
  const names={ideas:'方案比较',review:'复核',build:'工程分析',small:'小改动建议',api:'文字问答',t3:'工程分析'}
  document.addEventListener('click',e=>{
    const trigger=e.target.closest('#textConsult')
    if(!trigger||document.querySelector('#consultBox'))return
    e.preventDefault()
    const source=document.getElementById(sg?'input':'jobText')
    const box=document.createElement('dialog')
    box.id='consultBox';box.setAttribute('aria-labelledby','consultHeading')
    box.innerHTML='<div class="consult-top"><h2 id="consultHeading">单次问答</h2><button id="consultClose" aria-label="关闭单次问答">关闭</button></div>'+
      '<p>只发送下方文字，不自动附带对话、项目或附件。独立使用本机客户端或 API，可能产生费用。不计入工程路由池预算。</p>'+
      '<label for="consultText">问题</label><textarea id="consultText" rows="5" maxlength="6000" placeholder="输入问题或粘贴要分析的文字"></textarea>'+
      '<div class="consult-select"><label for="consultClient">执行器</label><select id="consultClient" disabled></select><button id="consultSend" disabled>发送问题</button></div>'+
      '<p id="consultReason"></p><p id="consultStatus" role="status">正在检查本机配置…</p>'+
      '<div id="consultResult" role="region" aria-label="回答" tabindex="0" hidden></div>'
    document.body.append(box)
    const at=id=>box.querySelector('#consult'+id)
    const field=at('Text'),menu=at('Client'),send=at('Send'),reason=at('Reason'),status=at('Status'),result=at('Result')
    const content=source?.value||''
    if(content.length<=6000&&!content.includes('【资料引用'))field.value=content
    let clients=[],running='',pinned=false,timer,revision=0
    function validate(){
      const info=clients.find(x=>x.id===menu.value)
      send.disabled=!running&&(!info?.ready||!field.value.trim())
      if(running||!info)return
      status.textContent=info.ready?(info.id.endsWith('-api')?'使用 '+info.model:'使用本机客户端，登录状态以实际请求为准'):'请先配置 '+info.env
    }
    function predict(){
      const stamp=++revision,text=field.value.trim()
      clearTimeout(timer)
      reason.textContent=pinned?'手动选择 · 不自动切换执行器':''
      validate()
      if(!text||pinned||!clients.length||running)return
      timer=setTimeout(async()=>{
        try{
          const pick=sg?(await rpc('plan',{prompt:text,provider:'router',mode:'auto'}))?.roleHint:TaskRouting.plan(text)
          const tag=sg?pick?.id:pick.route
          if(!box.open||pinned||running||stamp!==revision)return
          if(!names[tag]){
            reason.textContent=tag==='library'?'资料问题请回任务中心查本机原文。这里不会读取资料。':'请确认执行器和要发送的内容。'
            return
          }
          const selected=priorities[tag].find(id=>clients.some(c=>c.id===id&&c.ready))
          if(selected)menu.value=selected
          reason.textContent=(pick?.source==='svm'||pick?.source==='本机 SVM'?'本机 SVM':'本机规则')+' · '+names[tag]+(selected?' · 可手动更换':' · 请手选执行器')
          validate()
        }catch{if(box.open&&stamp===revision)reason.textContent='未获得本机建议，可手动选择。'}
      },110)
    }
    function abort(){
      if(!running)return
      const id=running
      rpc('assistAbort',{id}).catch(()=>{})
    }
    box.addEventListener('keydown',event=>event.stopPropagation())
    box.addEventListener('close',()=>{
      clearTimeout(timer);revision++;abort()
      field.value='';result.textContent='';box.remove()
      if(trigger.isConnected)trigger.focus({preventScroll:true})
    },{once:true})
    at('Close').onclick=()=>box.close()
    field.oninput=()=>{result.hidden=true;result.textContent='';predict()}
    menu.onchange=()=>{pinned=true;result.hidden=true;result.textContent='';predict()}
    send.onclick=async()=>{
      if(running){send.disabled=true;status.textContent='正在取消…';abort();return}
      const provider=menu.value,text=field.value.trim()
      if(!text||!clients.some(c=>c.id===provider&&c.ready))return
      const id=crypto.randomUUID()
      revision++;running=id;menu.disabled=true;field.readOnly=true;send.textContent='停止'
      result.hidden=true;status.textContent='已提交，等待回复…'
      try{
        const r=await rpc('assistSend',{id,provider,text})
        if(!box.open||id!==running)return
        result.textContent=r.answer;result.hidden=false
        status.textContent=r.label+' · '+r.model+' · '+(r.duration/1000).toFixed(1)+' 秒'
      }catch(error){if(box.open)status.textContent=error.message}
      finally{if(id===running){running='';field.readOnly=false;menu.disabled=false;send.disabled=false;send.textContent='发送问题'}}
    }
    box.showModal()
    field.focus()
    rpc('assistList').then(list=>{
      if(!box.open)return
      clients=list
      for(const c of list)menu.add(new Option(c.label+(c.ready?'':' · 待配置'),c.id))
      menu.value=(list.find(c=>c.ready)||list[0]).id
      menu.disabled=false;predict()
      if(content.length>6000||content.includes('【资料引用'))reason.textContent='未带入超长草稿或资料引用，请手动粘贴需要的部分。'
    }).catch(error=>{if(box.open)status.textContent=error.message})
  })
})()
