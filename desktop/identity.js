'use strict'
;(async()=>{
  const $=s=>document.querySelector(s),main=$('#lockScreen'),area=$('#accountArea')
  const icon=n=>'<i data-lucide="'+n+'"></i>',grow='<span class="grow"></span>'
  const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;')
  const btn=(a,label,style='',val='')=>'<button type="button" data-do="'+a+'" class="'+style+'" data-val="'+esc(val)+'">'+label+'</button>'
  const draw=()=>{passwordControls();lucide.createIcons()}
  const call=async(...args)=>{
    try{return await desk.call(...args)}
    catch(e){throw Error(e.message.replace(/^Error invoking remote method.*?Error: /,''))}
  }
  function notify(msg){
    const target=$('#accountEditor .message')||$('#credentials .message')||$('#accountNotice')
    target.hidden=false;target.textContent=msg
  }
  // The password estimator is only needed on the login and account screens.
  let passwordLoad
  function loadEstimator(){
    if(window.zxcvbn)return Promise.resolve()
    return passwordLoad??=new Promise((resolve,reject)=>{
      const script=document.createElement('script')
      script.src='vendor/zxcvbn.js'
      script.onload=()=>resolve()
      script.onerror=()=>{passwordLoad=null;reject(Error('无法加载本地密码检查组件'))}
      document.head.append(script)
    })
  }
  let sessionInfo=await call('session'),switching=false
  function passwordControls(){
  for(const input of document.querySelectorAll(':is(#credentials,#securityForm) input[type=password]:not(.protected-field)')){
    const box=document.createElement('span'),button=document.createElement('button')
    box.className='password-field'
    input.classList.add('protected-field')
    input.before(box)
    box.append(input,button)
    button.type='button'
    button.className='reveal'
    const subject=input.id==='secret'?'密钥':'密码'
    function reveal(visible){
      input.type=visible?'text':'password'
      button.title=(visible?'隐藏':'显示')+subject
      button.setAttribute('aria-label',button.title)
      button.setAttribute('aria-pressed',String(visible))
      button.innerHTML=icon(visible?'eye-off':'eye')
    }
    reveal(false)
    button.addEventListener('click',()=>{reveal(input.type==='password');lucide.createIcons()})
    input.form?.addEventListener('submit',()=>{
      if(input.type==='text'){reveal(false);lucide.createIcons()}
    },true)
  }
}
function strengthBar(){
  return '<div class="strength" aria-live="polite"><i></i><i></i><i></i><small>至少 8 位 · 本机离线评估，建议使用较长的独立口令</small></div>'
}
document.addEventListener('input',e=>{
  const f=e.target.form,box=f?.querySelector('.strength')
  if(!box)return
  const value=(f.elements.newPassword||f.elements.password).value
  const {level:n,message}=passwordReport(value,f.elements.name.value)
  box.dataset.score=value?String(n):''
  box.querySelector('small').textContent=value?message:'至少 8 位 · 本机离线评估，建议使用较长的独立口令'
})
function expiryDate(ts){
  return new Date(ts).toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false})
}
function durationField(days=30){
  return '<label class="duration">有效期<input name="days" type="number" min="1" max="365" step="1" required value="'+days+'">天</label>'
}
document.addEventListener('change',e=>{
  if(e.target.name!=='remember')return
  const row=e.target.closest('.remember-option').querySelector('.remember-time')
  row.hidden=!e.target.checked
  row.querySelector('input').disabled=row.hidden
})
function savedLogins(){
  return (sessionInfo.remembered||[]).map(({name,expires})=>btn('savedLogin',icon('key-round')+'<span class="grow clip">'+esc(name)+' · 快捷登录</span><small>'+expiryDate(expires)+' 到期</small>','outline saved-login',name)).join('')
}
let savedRefresh
function scheduleSavedRefresh(){
  clearTimeout(savedRefresh)
  if(!sessionInfo.remembered?.length)return
  const until=Math.min(...sessionInfo.remembered.map(s=>s.expires))
  function prune(){
    if(!sessionInfo.locked||switching)return
    if(Date.now()<until){scheduleSavedRefresh();return}
    sessionInfo.remembered=sessionInfo.remembered.filter(s=>s.expires>Date.now())
    document.querySelectorAll('.saved-login').forEach(b=>{
      if(!sessionInfo.remembered.some(s=>s.name===b.dataset.val))b.remove()
    })
    scheduleSavedRefresh()
  }
  savedRefresh=setTimeout(prune,Math.min(60000,Math.max(1,until-Date.now())))
}
function resetPage(){
  $('.login-fields').innerHTML=`<h1>重置密码</h1><p class="muted">使用此前在账户设置中生成的恢复码。重置成功后该码失效。</p>
    <form id="credentials" data-method="resetPassword"><label>账户名<input name="name" required maxlength="24"></label>
    <label>恢复码<input name="code" autocomplete="off" required maxlength="80"></label>
    <label>新密码<input type="password" autocomplete="new-password" name="password" required maxlength="128"></label>${strengthBar()}
    <label>确认新密码<input type="password" autocomplete="new-password" name="repeat" required maxlength="128"></label>
    <div class="message" role="alert"></div><button type="submit" class="primary">重置密码</button></form>${btn('loginPage','返回登录','link')}`
  draw()
}
function fingerprintLogins(){
  if(!sessionInfo.fingerprints?.length)return btn('fingerHelp',icon('fingerprint')+'Windows Hello'+grow+'<small>如何绑定</small>'+icon('chevron-right'),'outline finger-login')
  return sessionInfo.fingerprints.map(name=>btn('fingerprintLogin',icon('fingerprint')+esc(name)+' · Windows Hello','outline finger-login',name)).join('')
}
function fingerPrompt(){
  return '<div class="finger-prompt" hidden role="status">'+icon('fingerprint')+'<span>请在 25 秒内触摸电脑上的指纹识别器，保持 SG Harness 在前台。</span><button type="button" class="link" data-do="cancelFinger">取消</button></div>'
}
function accountForm(create,names){
  const additional=create&&sessionInfo.name
  return `<form id="credentials" data-method="${create?'register':names?'switchAccount':'login'}">
    ${names?'<label>切换到<select name="name">'+names.map(n=>'<option>'+esc(n)+'</option>').join('')+'</select></label>':`<label>账户名<input name="name" placeholder="输入本机账户名" autocomplete="username" required maxlength="24"></label>`}
    <label>密码<input name="password" type="password" placeholder="${create?'至少 8 位':'输入密码'}" autocomplete="${create?'new-password':'current-password'}" required maxlength="128"></label>
    ${create?strengthBar():''}
    ${create?'<label>确认密码<input name="repeat" type="password" autocomplete="new-password" required maxlength="128" placeholder="再次输入密码"></label>':''}
    <div class="remember-option">
      <label class="remember-choice"><input type="checkbox" name="remember" checked>记住密码<span>重开自动登录可在账户设置中调整</span></label>
      <div class="remember-time">${durationField(30)}</div>
    </div>
    ${!create&&!names?fingerPrompt():''}
    <div class="message" role="alert"></div>
    <button type="submit" class="primary">${additional?'创建并切换账户':create?'创建账户并登录':names?'验证并切换':'登录'}${icon('arrow-right')}</button>
  </form>`
}
function loginPage(){
  const create=!sessionInfo.configured
  document.body.className='locked'
  main.innerHTML=`<section class="login-card"><div class="sunset"><img class="mark" src="icon.png" width="32" height="32" alt="" draggable="false">SG Harness <span>工作台</span></div>
    <div class="login-fields"><h1>${create?'创建本机账户':'欢迎回来'}</h1><p class="muted">${create?'本机还没有账户，请先创建。首个账户将接收这台电脑上已有的 Harness 记录。':sessionInfo.expired?'快捷登录已到期，请重新输入密码或使用已绑定的指纹。':'共用电脑请取消勾选「记住密码」。'}</p>
    ${create?'':fingerprintLogins()}
    ${accountForm(create)}
    ${create?'':btn('resetPage','忘记密码？','link')+savedLogins()}
    <p class="sub">${icon('hard-drive')}会话加密 · 请在账户设置生成恢复码</p></div></section>`
  draw()
  scheduleSavedRefresh()
  $('[name=name]').focus()
}
document.addEventListener('submit',async e=>{
  if(e.target.id!=='credentials')return
  e.preventDefault()
  const form=e.target
  const {name,password,repeat,code,remember,days}=Object.fromEntries(new FormData(form))
  const message=form.querySelector('.message')
  message.textContent=''
  if(repeat!==undefined&&repeat!==password){message.textContent='两次输入的密码不一致';return}
  try{
    if(form.dataset.method==='resetPassword'){
      sessionInfo=await call('resetPassword',{name,password,code})
      loginPage();notify('密码已重置，请使用新密码登录');return
    }
    await switchAccount(form.dataset.method,{name,password,remember:!!remember,days:remember?Number(days):undefined})
  }
  catch(err){message.textContent=err.message}

})
  async function switchAccount(action,values){
    if(switching)return
    switching=true
    const b=$('#credentials button[type=submit]')
    if(b)b.disabled=true
    try{
      await call(action,values)
      document.body.className='starting'
      location.reload()
    }catch(e){
      switching=false
      if(b)b.disabled=false
      throw e
    }
  }
  let anchor,accountRevision=0
  function collapse(){
    $('#accountEditor')?.remove()
    area.querySelector('[aria-expanded=true]')?.setAttribute('aria-expanded','false')
    $('#accountNotice').textContent=''
  }
  function panel(title,content){
    if(!anchor?.isConnected||!$('#config').open)return
    collapse()
    anchor.setAttribute('aria-expanded','true')
    const editor=document.createElement('div')
    editor.id='accountEditor'
    editor.innerHTML='<div class="row"><strong>'+esc(title)+'</strong>'+grow+btn('close','收起','outlined')+'</div>'+content+'<div class="message" role="alert"></div>'
    ;(anchor.closest('.accountLinks')||anchor).after(editor)
    draw()
    editor.scrollIntoView({block:'nearest'})
  }
  async function settings(){
    collapse()
    const revision=++accountRevision
    area.replaceChildren()
    const [s]=await Promise.all([call('session'),loadEstimator()])
    if(revision!==accountRevision)return
    sessionInfo=s
    $('#accountSummary').textContent=[s.owner?'本机主账户':'本机账户',s.saved?'快捷登录有效至 '+expiryDate(s.expires):'快捷登录未开启',s.saved&&s.automatic?'重开自动登录':''].filter(Boolean).join('  ·  ')
    const row=(id,img,name,hint='')=>btn(id,icon(img)+esc(name)+grow+'<small>'+esc(hint)+'</small>'+icon('chevron-down'),'prefLine accountRow')
    area.innerHTML='<h3>登录与安全</h3>'+
      row('remember','key-round','记住密码与自动登录',s.saved?'已记住':'未记住')+
      row('profile','lock-keyhole','修改账户名与密码','至少 8 位')+
      row('recoveryCode','shield-check',s.recovery?'重新生成恢复码':'生成恢复码',s.recovery?'已设置':'建议设置')+
      row('manageHello','fingerprint','Windows Hello',s.fingerprint?'已绑定':'未绑定')+
      '<div class="row accountLinks">'+btn('register','创建其他账户','outlined')+btn('switch','切换账户','outlined')+grow+btn('logout','退出登录','link')+'</div>'
    area.querySelector('[data-do=manageHello]').setAttribute('aria-expanded','false')
    draw()
  }
  function manageHello(){
    const bound=sessionInfo.fingerprint,revision=accountRevision
    const hint=bound?'当前账户已绑定 Windows Hello。解除后无法再用 Windows Hello 登录此账户，不影响 Windows 系统设置或其他账户。':'输入本机账户密码，再按 Windows 提示验证身份，即可绑定。'
    panel(bound?'管理 Windows Hello':'绑定 Windows Hello',
      '<p>'+hint+'</p><form id="securityForm"><label>本机账户密码<input name="password" type="password" required maxlength="128" autocomplete="current-password"></label>'+
      '<div class="row">'+grow+btn('close','取消','outlined')+'<button type="submit" class="primary">'+(bound?'确认解除绑定':'绑定 Windows Hello')+'</button></div></form>')
    const form=$('#securityForm')
    if(!form)return
    const submit=form.querySelector('[type=submit]')
    form.onsubmit=async ev=>{
      ev.preventDefault()
      if(!form.isConnected||submit.disabled)return
      submit.disabled=true
      try{
        const password=form.elements.password.value
        const state=bound?await call('removeFingerprint',{password,confirmRemoval:true}):await call('setFingerprint',{password})
        if(accountRevision!==revision)return
        if(state.fingerprint===bound)throw Error('Windows Hello 状态未改变，请重新检查')
        await settings()
      }catch(err){
        if(form.isConnected){
          form.reset()
          notify(err.message)
          form.elements.password.focus()
        }
      }finally{submit.disabled=false}
    }
  }
  window.accountPage=settings
  window.clearAccount=()=>{accountRevision++;collapse();anchor=null;area.replaceChildren()}
  document.addEventListener('click',async e=>{
    const b=e.target.closest('[data-do]')
    if(!b)return
    const action=b.dataset.do
    try{
      if(action==='close')return collapse()
      if(area.contains(b)&&!b.closest('#accountEditor')){
        if(b.getAttribute('aria-expanded')==='true')return collapse()
        collapse()
        anchor=b
      }
      if(action==='resetPage')return resetPage()
      if(action==='loginPage')return loginPage()
      if(action==='fingerHelp')return notify('登录后，在左下角本机账户中绑定 Windows Hello。')
      if(action==='savedLogin'||action==='fingerprintLogin')return await switchAccount(action==='savedLogin'?'useSaved':action,{name:b.dataset.val})
      if(action==='logout')return await switchAccount(action,{})
      if(action==='switch'){
        const names=await call('accountNames')
        if(!names.length)return notify('请先创建其他账户')
        return panel('切换账户',accountForm(false,names))
      }
      if(action==='register')return panel('创建其他账户','<p>会话、任务板与调度设置独立。系统登录、项目 API 和有权访问的磁盘文件仍由同一 Windows 用户共享。</p>'+accountForm(true))
      if(action==='manageHello')return manageHello()
      if(action==='forgetPassword'){await call(action);return await settings()}
      const profile=action==='profile',remember=action==='remember'
      const extra=profile?'<label>账户名<input name="name" value="'+esc(sessionInfo.name)+'" required maxlength="24"></label><label>新密码<input name="newPassword" maxlength="128" type="password" autocomplete="new-password" required></label>'+strengthBar()+'<label>确认新密码<input type="password" name="repeat" required></label>':
        remember?durationField(sessionInfo.days||30)+'<label class="auto-choice"><input name="automatic" type="checkbox" '+(sessionInfo.automatic?'checked':'')+'>关闭后重开自动登录</label>':''
      panel(b.childNodes[1]?.textContent||b.textContent,'<p>'+(profile?'修改后将清除快捷登录与 Hello 绑定。':action==='recoveryCode'?'生成后，之前的恢复码将立即失效。':'请验证本机账户密码。')+'</p><form id="securityForm"><label>当前密码<input type="password" name="password" required></label>'+extra+'<div class="row">'+(remember&&sessionInfo.saved?btn('forgetPassword','忘记已存密码'):grow)+'<button class="primary">确认</button></div></form>')
      $('#securityForm').onsubmit=async ev=>{
        ev.preventDefault()
        const data=Object.fromEntries(new FormData(ev.target))
        if(data.newPassword!==data.repeat)return notify('两次新密码不一致')
        try{
          if(profile){
            const form=ev.target,button=form.querySelector('button.primary')
            button.disabled=true
            try{
              const s=await call('updateProfile',data)
              sessionInfo=window.profile={...window.profile,...s}
              $('#prefsName').textContent=$('#profileName').textContent=s.name
              $('#prefsAvatar').textContent=$('#initial').textContent=Array.from(s.name)[0].toUpperCase()
              $('#greeting').textContent=$('#greeting').textContent.split('，')[0]+'，'+s.name
              $('#accountSummary').textContent=(s.owner?'本机主账户':'本机账户')+'  ·  快捷登录未开启'
              area.querySelector('[data-do=remember] small').textContent='未记住'
              const hello=area.querySelector('[data-do=manageHello] small')
              if(hello)hello.textContent='未绑定'
              for(const img of document.querySelectorAll('img[src^="harness-media:"]'))
                img.src=img.src.replace(/local\/\d+\//,'local/'+s.generation+'/')
              form.reset()
              form.elements.name.value=s.name
              form.elements.newPassword.dispatchEvent(new Event('input',{bubbles:true}))
              if(form.isConnected)form.parentElement.querySelector('.message').textContent=''
              if($('#config').open)$('#profileSaved').showModal()
            }finally{button.disabled=false}
            return
          }
          const s=await call(remember?'setRemember':action,{...data,days:Number(data.days),automatic:!!data.automatic})
          if(s.code)return panel('请离线保存恢复码','<p>仅展示一次。使用后需要重新生成。</p><pre>'+esc(s.code)+'</pre>')
          await settings()
        }catch(err){notify(err.message)}
      }
    }catch(err){notify(err.message)}
  })
  $('#config').addEventListener('close',()=>{if(!$('#config').open)window.clearAccount()})
  if(sessionInfo.locked){
    await loadEstimator()
    return loginPage()
  }
  window.profile=sessionInfo
  // In production, read the bundle in parallel with the signed-in user's index.
  if(typeof workbenchFiles==='undefined'){
    const preload=document.createElement('link')
    preload.rel='preload';preload.as='script';preload.href='workbench.js'
    document.head.append(preload)
  }
  const data={}
  document.body.className='unlocked opening'
  const engine=call('info')
  engine.catch(()=>{})
  window.engineInfo=engine
  await Promise.all(['sessions','runs','lastView','preferences'].map(async name=>{
    let value=await call('history',{name})
    if(['sessions','runs'].includes(name)&&sessionInfo.owner&&value===null&&localStorage.getItem(name)!==null){
      value=localStorage.getItem(name)
      await call('history',{name,value})
      if(await call('history',{name})===value)localStorage.removeItem(name)
    }
    data[name]=value
  }))
  window.privateHistory={getItem:name=>data[name],setItem(name,value,pages,branch,removeId,variant,returnInput){
    if(!branch&&!removeId&&!variant)data[name]=value
    return call('history',{name,value,pages,branch,removeId,variant,returnInput}).then(()=>{if(branch||removeId||variant)data[name]=value;return true},e=>{window.failed(e);return false})
  }}
  $('#profile').onclick=()=>openSettings('account')
  $('#profileName').textContent=sessionInfo.name
  $('#initial').textContent=Array.from(sessionInfo.name)[0].toUpperCase()
  for(const file of typeof workbenchFiles==='undefined'?['workbench.js']:workbenchFiles){
    const script=document.createElement('script')
    script.src=file;script.async=false
    document.body.append(script)
  }
})().catch(e=>{
  document.body.className='locked'
  document.getElementById('lockScreen').textContent='账户加载失败 · '+e.message
})

