'use strict'
// Local desktop owner only. This is an explicit one-off consultation, independent
// of task delegation. Never include a project, attachments or conversation history.
const clients=require('./clients.cjs')
const {executable,processRun}=require('./runtime.cjs')
const sensitive=/(?:\bsk-[\w-]{12,}|\bAIza[\w-]{18,}|\bAQ\.[\w-]{15,}|\b(?:gh[opsu]_|github_pat_)[\w-]{18,}|BEGIN .*PRIVATE KEY|\bbearer\s+\S+|(?:password|api[ _-]?key|secret|token|密钥|口令|密码)\s*["']?\s*[:：=]\s*\S+)/i
function scrub(text){
  for(const k of ['OPENAI_API_KEY','GEMINI_API_KEY','DEEPSEEK_API_KEY','CURSOR_API_KEY','GOOGLE_API_KEY']){
    const s=process.env[k]?.trim()
    if(s&&s.length>=8)text=text.replaceAll(s,'[隐藏]')
  }
  return text.split(/\r?\n/).map(line=>sensitive.test(line)?'[已隐藏疑似凭据]':line).join('\n')
}
function decode(text){
  const raw=String(text||'').trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'')
  const a=raw.indexOf('{'),b=raw.lastIndexOf('}')
  if(a>=0&&b>a){
    try{
      const data=JSON.parse(raw.slice(a,b+1))
      if(typeof data.answer==='string'&&data.answer.trim())return scrub(data.answer.trim()).slice(0,12000)
    }catch{}
  }
  throw Error('执行器未返回有效答案。请缩短问题或重新选择执行器。')
}
class TextSession {
  constructor(){this.current=null}
  stop(){this.current?.controller.abort()}
  async handle(accounts,action,data={}){
    if(accounts?.user?.id!=='owner'||accounts.expired()||accounts.changing)throw Error('仅本机首个账户可使用系统中的客户端和 API 凭据')
    if(action==='assistList')return clients.ids.map(id=>clients.describe(id,executable))
    if(action==='assistAbort'){
      if(this.current?.id===data?.id&&this.current.generation===accounts.generation)this.stop()
      return {ok:true}
    }
    if(action!=='assistSend'||!clients.ids.includes(data?.provider)||typeof data?.id!=='string'||!/^[a-z0-9-]{12,48}$/i.test(data.id))throw Error('无效的问答请求')
    if(this.current)throw Error('请等待上次问答结束')
    const text=typeof data.text==='string'?data.text.trim():''
    if(!text||text.length>6000)throw Error('请输入 1 至 6000 字的问题')
    if(sensitive.test(text)||scrub(text)!==text.replace(/\r\n/g,'\n'))throw Error('文字可能含有凭据，请删除后重试')
    const info=clients.describe(data.provider,executable)
    if(!info.ready)throw Error(info.label+' 尚不可用，请先配置 '+info.env)
    const controller=new AbortController()
    const {generation}=accounts
    this.current={id:data.id,controller,generation}
    const start=Date.now()
    const active=()=>accounts.generation===generation&&!accounts.expired()&&!accounts.changing&&accounts.user?.id==='owner'
    const guard=setInterval(()=>{if(!active())controller.abort()},500)
    try{
      const prompt='You are a single-turn text assistant. No tools, files, shell, external actions, or history. Answer in the language of the request. Output only one valid JSON object with exactly one string field "answer". Do not claim to have run anything. Request as JSON:\n'+JSON.stringify({text})
      const value=await clients.request(info.id,prompt,controller.signal,executable,processRun)
      if(controller.signal.aborted||!active())throw Error('已取消')
      return {answer:decode(value.text),provider:info.id,label:info.label,model:scrub(value.model||info.model),duration:Date.now()-start,usage:value.usage||{}}
    }catch(error){
      if(controller.signal.aborted||!active())throw Error('问答已取消')
      throw Error(scrub(String(error.message||'问答失败')).slice(0,280))
    }finally{clearInterval(guard);this.current=null}
  }
}
module.exports={TextSession,decode,sensitive}
