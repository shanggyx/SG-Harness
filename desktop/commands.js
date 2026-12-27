'use strict'
const commandOptions=[
  ['/goal','持续迭代目标','目标描述','Target'],
  ['/context','查看上下文与保留内容','','Layers'],
  ['/compact','压缩早期对话','[保留重点]','Minimize2'],
  ['/review','检查变更、待办、类型或最近文件','[检查范围]','ScanSearch'],
  ['/整理','整理文件 · 选取、预览和撤销','','FolderOpen'],
  ['/移除','移动到可恢复区 · 需勾选确认','','Archive'],
  ['/search','选择按名称或内容查找项目','关键词','Search'],
  ['/files','浏览目录或搜索文件名','[目录或名称]','Files'],
  ['/memory','管理个人偏好与项目记忆','','NotebookPen'],
  ['/docker','临时容器 · 不挂载项目，留空查看镜像','[本地镜像 命令]','Container'],
  ['/ls','只读列出本机文件和子目录','目录名或本机路径','FolderOpen'],
  ['/refs','查找配置中的文件引用','应用名或目录 文件名','Search'],
  ['/open','本机打开文件或目录','路径或文件名','FolderOpen'],
  ['/read','读取文件','相对路径','FileText'],
  ['/find','搜索项目文本','关键词','Search'],
  ['/finddir','在本机查找文件夹','目录名','FolderSearch'],
  ['/locate','定位函数或类','符号名','ScanSearch'],
  ['/diff','查看 Git 变更','','GitCompare'],
  ['/verify','核对测试结果，需审批','测试命令，如 node --test','ListChecks'],
  ['/run','运行命令，需审批','命令','Terminal']
]
// Render saved and live local results alike. Keep the original output for copying.
function renderCommand(div,prompt,text,failed){
  const [name,...parts]=prompt.split(/\s+/)
  const cmd=name.toLowerCase(),arg=parts.join(' ').replace(/^["']|["']$/g,'')
  const option=commandOptions.find(([key])=>key===cmd)
  const exit=/^(?:\[exit_code=|\(no output, exit_code=)(-?\d+)/.exec(text)
  const missingDir=cmd==='/files'&&text.startsWith('[error] Not a directory:')
  const missingFile=cmd==='/read'&&text.startsWith('[error] File not found:')
  const failure=failed||missingFile||(cmd!=='/read'&&(text.startsWith('[error]')||Number(exit?.[1]||0)!==0))
  let title=option?.[1]?.split(/[，·]/)[0].trim()||'本地命令',hint=arg,body=text,action=''
  if(missingDir||cmd==='/files'&&text==='没有匹配的文件或目录'){
    title=missingDir?'找不到这个目录':'项目中没有匹配项'
    hint='请检查「'+arg+'」的名称，或用 /files 查看当前项目。'
    if(arg&&!/[\\/:*?"<>|\r\n]/.test(arg))action='/finddir '+arg
  }else if(missingFile){
    title='找不到文件'
    hint='请确认「'+arg+'」相对于项目根目录的路径。'
    const basename=arg.split(/[\\/]/).pop()
    if(basename)action='/files '+basename
  }else if(cmd==='/verify'&&!failed&&text.startsWith('=== QUICK VERIFY REPORT ===')){
    const pass=text.endsWith('=== VERDICT: ALL_GATES_PASSED ===')
    const unknown=text.endsWith('=== VERDICT: INCOMPLETE_VERIFICATION ===')
    title=pass?'本次测试通过':unknown?'缺少有效测试，待检查':'本次测试未通过'
    hint=text.match(/^通过 \d+ · 失败 \d+ · 跳过或待实现 \d+$/m)?.[0]||
      (unknown?'未读到有效统计，请检查测试范围和输出。':'请展开查看命令和结果。')
    action=pass?'':prompt
    div.dataset.verdict=pass?'passed':unknown?'unverified':'failed'
  }else if(failure){
    title=exit?'命令退出 · 退出码 '+exit[1]:(option?title+'失败':'无法执行本地命令')
    const reason=text.replace(/^(?:\[error\]|\w+Error:)\s*/,'')
    hint=exit?arg:reason.startsWith('Path escapes workspace')?'路径超出了当前项目，请使用项目内的路径。':
      /[一-龥]/.test(reason)?reason.split('\n')[0].slice(0,160):'请检查命令参数和项目访问权限。'
  }else if(cmd==='/files'){
    const empty=text==='(empty)'
    const paths=text.split('\n'),limit=paths.at(-1).startsWith('...(')||paths.at(-1).startsWith('… ')?paths.pop():''
    title=empty?'目录为空':paths.length?'文件与目录 · '+paths.length:'未找到匹配项'
    hint=[arg||'当前项目',limit.startsWith('...(')?'仅显示前 200 项':limit].filter(Boolean).join(' · ')
    body=empty?'':paths.join('\n')
  }else if(cmd==='/find'){
    const count=/^Found (\d+) match\(es\)(.*):\r?\n/.exec(text)
    if(count){
      title='找到 '+count[1]+' 处匹配'+(count[2]?' · 已截断':'')
      body=text.slice(count[0].length)
    }else if(text.startsWith('(no matches for /')){
      title='未找到匹配文本'
      hint='项目文本中没有「'+arg+'」，请尝试更短的关键词。'
      body=''
    }
  }else if(cmd==='/locate'){
    const [summary,...matches]=text.split('\n')
    title=matches[0]==='没有匹配的文件'?'未定位到符号':'符号定位'
    hint=summary
    body=matches[0]==='没有匹配的文件'?'':matches.join('\n')
  }else if(cmd==='/run'||cmd==='/docker'){
    title=cmd==='/run'?'命令已执行':'临时容器'
    if(exit){hint='执行成功，没有输出。';body=''}
  }
  div.classList.remove('error')
  div.classList.add('tool','commandResult')
  div.dataset.command=cmd
  const head=actElement(div,'div','diffHeading')
  const glyph=actElement(head,'span','diffGlyph')
  glyph.append(lucide.createElement(lucide.icons[failure||div.dataset.verdict&&div.dataset.verdict!=='passed'?'CircleAlert':option?.[3]]||lucide.icons.Terminal))
  const caption=actElement(head,'div','diffCaption')
  actElement(caption,'b','',title)
  if(hint)actElement(caption,'small','',hint)
  if(action){
    const button=actElement(caption,'button','commandHint',cmd==='/verify'?'填入命令重试 →':cmd==='/files'?'在本机查找文件夹 →':'在项目中查找文件 →')
    button.title=action
    button.onclick=()=>{
      const input=$('input')
      if(input.value.trim())return toast('请先保留或清空草稿，再输入 '+action)
      composerHistory.prepare()
      input.value=action
      input.focus()
      input.dispatchEvent(new Event('input'))
    }
  }
  if(!body||(cmd==='/files'&&body==='没有匹配的文件或目录'))return
  const details=actElement(div,'details','diffDetails')
  details.open=!failure&&body.length<2000&&body.split('\n',13).length<=12
  actElement(details,'summary','',failure?'原始输出':cmd==='/files'?'查看路径':'查看内容')
  actElement(details,'pre','diffCode',body)
}

const goalOptions=[
  commandOptions[0],
  ['/goal status','查看目标、进度与验收记录','','ListChecks'],
  ['/goal pause','暂停当前目标','','Pause'],
  ['/goal resume','从上次进度继续','[--rounds 轮数]','Play'],
  ['/goal --rounds','设置本批迭代上限','轮数 目标描述','Repeat']
]
function commandMatches(value){
  const q=value.trimStart()
  if(!q.startsWith('/')||q.includes('\n'))return []
  return (/^\/goal(?: |$)/.test(q)?goalOptions:commandOptions).filter(([name])=>name.startsWith(q))
}
function parseGoal(value){
  let arg=value.slice(5).trim()
  if(!arg||arg==='status'||arg==='pause')return {action:arg||'status'}
  const resume=/^resume(?:\s|$)/.test(arg)
  if(resume)arg=arg.slice(6).trim()
  const batch=arg.match(/^--rounds\s+(\d+)(?:\s|$)/)
  if(!batch&&arg.startsWith('--'))throw Error('用法  /goal --rounds 20 目标描述')
  const rounds=batch?Number(batch[1]):8
  if(batch)arg=arg.slice(batch[0].length).trim()
  if(rounds<1||rounds>1000)throw Error('每批可设置 1 至 1000 轮')
  if(resume&&arg)throw Error('用法  /goal resume --rounds 20')
  if(!resume&&(!arg||arg.length>500))throw Error('请填写 1 至 500 字的目标描述')
  return {action:resume?'resume':'create',rounds,text:arg}
}
function setupCommands(){
  const input=$('input'),menu=$('cmdMenu'),list=$('cmdList'),coach=$('cmdNote')
  let choices=[],selected=0,previous
  function close(){
    if(menu.matches(':popover-open'))menu.hidePopover()
    if(input.getAttribute('aria-expanded')!=='false')input.setAttribute('aria-expanded','false')
    if(input.hasAttribute('aria-activedescendant'))input.removeAttribute('aria-activedescendant')
    previous=null
  }
  function place(){
    if(!menu.matches(':popover-open'))return
    const rect=input.closest('.composer').getBoundingClientRect()
    const bottom=Math.max(innerHeight-rect.top+10,12)
    menu.style.bottom=bottom+'px'
    menu.style.width=Math.min(rect.width,560)+'px'
    menu.style.left=Math.max(8,rect.left)+'px'
    const room=Math.max(110,innerHeight-bottom-12)
    menu.style.maxHeight=room+'px'
    const row=list.firstElementChild?.offsetHeight
    if(row)list.style.maxHeight=Math.max(1,Math.floor((room-48)/row))*row+'px'
  }
  function highlight(i){
    selected=(i+choices.length)%choices.length
    Array.from(list.children).forEach((el,index)=>el.setAttribute('aria-selected',index===selected))
    const option=list.children[selected]
    input.setAttribute('aria-activedescendant',option.id)
    option.scrollIntoView({block:'nearest'})
  }
  function complete(i){
    const [name,,args]=choices[i]
    composerHistory.prepare()
    input.value=name+(args?' ':'')
    input.focus()
    input.dispatchEvent(new Event('input'))
    if(name!=='/goal')close()
  }
  function refresh(){
    const raw=input.value.trimStart()
    if(!ready||document.activeElement!==input||input.matches(':disabled')||input.selectionEnd!==input.value.length||
      running&&!current?.goal||pendingEdit||document.querySelector('dialog[open]'))return close()
    if(previous===raw)return place()
    close()
    const goal=/^\/goal(?: |$)/.test(raw)
    choices=running?goalOptions.filter(([name])=>name==='/goal pause'&&name.startsWith(raw)):commandMatches(raw)
    const hint=goal?'每批默认 8 轮，可用 --rounds 设置上限 · 停止后可继续':
      commandOptions.find(([name])=>raw.startsWith(name+' '))?.[1]
    if(!choices.length&&!hint&&(!/^\/[a-z-]+$/i.test(raw)||running))return
    previous=raw
    list.replaceChildren()
    choices.forEach(([name,label,args,glyph],i)=>{
      const option=document.createElement('button')
      option.id='cmd-'+i
      option.tabIndex=-1
      option.setAttribute('role','option')
      option.append(lucide.createElement(lucide.icons[glyph]))
      for(const [tag,txt] of [['b',name],['span',args],['small',label]]){
        const part=document.createElement(tag)
        part.textContent=txt
        option.append(part)
      }
      option.onpointermove=()=>highlight(i)
      option.onmousedown=e=>e.preventDefault()
      option.onclick=()=>complete(i)
      list.append(option)
    })
    coach.textContent=hint||(choices.length?'↑ ↓ 选择　Tab 补全　Esc 收起':'没有匹配的命令，输入 / 查看全部')
    menu.showPopover()
    input.setAttribute('aria-expanded','true')
    place()
    if(choices.length)highlight(0)
  }
  function key(e){
    if(!menu.matches(':popover-open'))return false
    if(e.key==='Escape')close()
    else if(!choices.length)return false
    else if(e.key==='ArrowDown'||e.key==='ArrowUp')highlight(selected+(e.key==='ArrowDown'?1:-1))
    else if(e.key==='Tab'||(e.key==='Enter'&&!e.ctrlKey&&!e.shiftKey&&choices[selected][0]!==input.value.trim()))complete(selected)
    else return false
    e.preventDefault()
    return true
  }
  input.addEventListener('input',refresh)
  input.addEventListener('focus',refresh)
  input.addEventListener('blur',close)
  input.addEventListener('click',refresh)
  window.addEventListener('resize',place)
  new ResizeObserver(place).observe(input.closest('.composer'))
  return {key,close,refresh}
}
let openingGoal=false
async function goalCommand(prompt,chosen){
  if(openingGoal||pendingEdit||window.uploading||switchingChat||queuedAssets.length)return toast('请先结束编辑或移除附件')
  const request=parseGoal(prompt)
  const clear=()=>{if(!chosen){commands.close();clearSentDraft();update()}}
  if(running){
    if(current?.goal&&request.action==='pause'){clear();$('stop').click()}
    return
  }
  if(request.action==='status'){clear();$('goals').click();return}
  if(pending&&request.action!=='pause')return toast('请先续跑或归档项目检查点')
  if(request.action!=='pause'&&conn.pin&&lastView?.rows[conn.pin]?.locked){
    $('quota').click()
    return toast('请先解锁指定账号')
  }
  if(!chosen&&request.action!=='pause'&&conn.provider!=='router'){
    if(!await consent('使用自动分流持续执行？','当前为直连模型。持续任务由调度池执行，可在模型与连接中指定账号。本批最多 '+request.rounds+' 轮。','使用调度池'))return
  }
  const owner=session
  openingGoal=true
  try{
    const board=await call('board')
    if(session!==owner||switchingChat||running)return
    const available=board.goals.filter(g=>['active','paused'].includes(g.status))
    let g=available.find(g=>g.id===(chosen||session.goalId))
    if(!g&&!chosen&&!session.goalId&&available.length===1)g=available[0]
    if(request.action==='create'){
      const text=request.text
      const result=await call('goal',{action:'create',title:text.replace(/\s+/g,' ').slice(0,150),
        criteria:'满足目标全部要求，提供可复现的检查结果与剩余问题。',steps:text.replace(/\s+/g,' ')})
      g=result.goals[0]
    }else if(!g){
      $('goals').click()
      return toast('请在目标列表中选择要操作的里程碑')
    }
    if(request.action==='pause'){
      if(g.status==='active')await call('goal',{action:'pause',goal:g.id})
      clear()
      return toast('已暂停 · '+g.title)
    }
    if(g.status==='paused')await call('goal',{action:'resume',goal:g.id})
    if(session!==owner||running||switchingChat)return
    if(!chosen&&$('input').value.trim()!==prompt)return toast('输入已变化，目标已保存在项目目标页')
    session.goalId=g.id
    return await submit((request.action==='create'?'持续目标 · ':'继续目标 · ')+g.steps[g.evidence.length],false,null,
      {id:g.id,index:g.evidence.length,rounds:request.rounds})
  }finally{openingGoal=false}
}
if(typeof module!=='undefined')module.exports={commandMatches,parseGoal}
