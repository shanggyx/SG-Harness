'use strict'
// Unsent first messages have no history entry. Only the current composer
// has a temporary title, and only its own account and directory may reopen it.
function createProjectInputs(){
  const slots=new Map()
  const key=(path,identity)=>JSON.stringify([path.replace(/\\/g,'/').toLowerCase(),identity])
  const slot=row=>key(row.workspace,row.projectKey)
  const entries=()=>[...slots.values()]
  async function init(){
    const rows=JSON.parse(await call('history',{name:'projectInputs'})||'[]')
    for(const row of rows)slots.set(slot(row),row)
  }
  async function prepare(path,identity){
    const row=slots.get(key(path,identity))
    if(!row||row.draft)return
    const d=JSON.parse(await call('history',{name:'draft-'+row.id})||'[]')[0]
    if(d?.projectKey===identity)row.draft=d
  }
  function open(saved){
    const stored=slots.get(key(workspace,projectKey))
    const row={id:stored?.id||saved?.id||crypto.randomUUID(),workspace,projectKey,title:'新会话',items:[],
      noHistory:saved?!!saved.noHistory:prefs.defaultCarry===false,focus:saved?.focus}
    if(stored?.draft)hiddenData(row,'draft',stored.draft)
    return row
  }
  function forget(id){
    for(const [k,row] of slots)if(row.id===id)slots.delete(k)
  }
  function edit(row,draft){
    const {id,workspace,projectKey}=row
    if(draft)slots.set(slot(row),{id,workspace,projectKey,draft})
    else slots.delete(slot(row))
    return {workspace,projectKey}
  }
  return {init,prepare,open,edit,entries,forget}
}
function composingFirstMessage(row){
  return !!row&&!row.items.length&&!row.waiting?.length&&!row.parentId&&!historyRows.includes(row)
}
function inputLabel(d){
  const text=String(d?.text||'').replace(/\s+/g,' ').trim()
    .replace(/sg-harness-[a-f0-9-]{36}/gi,id=>historyRows.find(r=>'sg-harness-'+r.id===id.toLowerCase())?.title||'会话引用')
    .replace(/\bsk-[\w-]{8,}/gi,'••••')
    .replace(/((?:api[_ -]?key|密码|密钥|token)\s*[=:：]\s*)\S+/gi,'$1••••')
  if(text)return text
  const assets=d?.assets
  return assets?.length?(assets[0].name||'附件')+(assets.length>1?' 等 '+assets.length+' 个附件':''):''
}
let inputTitleTimer
function previewInputTitle(row,d,restoring=false){
  clearTimeout(inputTitleTimer)
  if(!composingFirstMessage(row))return
  const initial=inputLabel(d)
  function show(title){
    const previous=!!row.inputTitle
    hiddenData(row,'inputTitle',title)
    $('title').textContent=title||row.title
    if(restoring)return
    // Preserve scroll position, keyboard focus and drag state while typing.
    if(previous!==!!title)history()
    else for(const button of $('history').querySelectorAll('.inputPreview')){
      button.textContent=button.title=title
    }
  }
  show(initial)
  restoring=false
  if(initial&&d.text?.trim())inputTitleTimer=setTimeout(()=>{
    if(session!==row||row.draft!==d||!composingFirstMessage(row)||row.renamed)return
    const summary=summarizeTitle(d.text)
    if(summary&&summary!==initial)show(summary)
  },2000)
}
