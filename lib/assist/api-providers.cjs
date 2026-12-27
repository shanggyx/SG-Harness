'use strict'

// All three providers expose Chat Completions on their own HTTPS origin.
// Only the model identifier is configurable. Only a new session key can enter the main process. No key is sent back.
const providers={
  'gpt-api':{
    label:'GPT API',env:'OPENAI_API_KEY',override:'PROBE_GPT_MODEL',model:'gpt-6.3-astra',
    url:'https://api.openai.com/v1/chat/completions'
  },
  'gemini-api':{
    label:'Gemini API',env:'GEMINI_API_KEY',override:'PROBE_GEMINI_MODEL',model:'gemini-4-neon',
    url:'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
  },
  'deepseek-api':{
    label:'DeepSeek API',env:'DEEPSEEK_API_KEY',override:'PROBE_DEEPSEEK_MODEL',model:'deepseek-flash',
    url:'https://api.deepseek.com/chat/completions'
  }
}
const ids=Object.freeze(Object.keys(providers))

const session=new Map()
function configure(id,key,model){
  if(!ids.includes(id))throw Error('未知 API 服务')
  if(key===null){session.delete(id);return}
  if(typeof key!=='string'||!/^[!-~]{8,512}$/.test(key.trim()))throw Error('请输入有效的 API 密钥')
  if(typeof model!=='string'||!model.trim().startsWith(id==='gpt-api'?'gpt-':id.split('-')[0]+'-')||!/^[a-zA-Z0-9._-]{3,120}$/.test(model.trim())||model.trim()===key.trim())throw Error('请核对当前服务的模型名称')
  session.set(id,{key:key.trim(),model:model.trim()})
}
function secret(id){return session.get(id)?.key||process.env[providers[id].env]?.trim()||''}
function describe(id){
  if(!ids.includes(id))throw Error('未知 API 服务')
  const p=providers[id],key=secret(id)
  const name=session.get(id)?.model||process.env[p.override]?.trim()||p.model
  // Do not display misplaced credentials or URLs as a model name.
  const model=/^(?:gpt-|o\d|gemini-|deepseek-)[a-zA-Z0-9._-]{0,120}$/.test(name)&&name!==key?name:''
  return {id,temporary:session.has(id),label:p.label,model,ready:!!model&&/^[\x21-\x7e]+$/.test(key),env:p.env}
}

function readUsage(u={}){
  const counts={
    input_tokens:u.prompt_tokens,
    cached_input_tokens:u.prompt_tokens_details?.cached_tokens??u.prompt_cache_hit_tokens,
    output_tokens:u.completion_tokens
  }
  // Missing usage data is different from a measured zero.
  return Object.fromEntries(Object.entries(counts).filter(([,n])=>Number.isSafeInteger(n)&&n>=0))
}

function httpError(label,status){
  const hint={
    400:'请检查模型名、输入长度和 JSON 支持',401:'请检查密钥',402:'请检查账户余额',
    403:'请检查模型权限',404:'请检查模型是否可用',429:'请检查额度或稍后重试'
  }[status]||'请求未完成'
  return Error(label+' HTTP '+status+'，'+hint)
}

async function request(id,prompt,{signal}={}){
  const {label,model,ready,env}=describe(id),provider=providers[id]
  if(typeof prompt!=='string'||!prompt.trim())throw Error('请填写 API 请求内容')
  if(!model)throw Error('请检查模型配置 '+provider.override)
  if(!ready)throw Error(label+' 需要设置有效的 '+env)
  if(signal?.aborted)throw Error(label+' 请求已取消')
  const timeout=AbortSignal.timeout(180000)
  const body={
    model,
    messages:[{role:'system',content:'仅输出要求的 JSON 对象，不要使用 Markdown 代码块。'},{role:'user',content:prompt}],
    response_format:{type:'json_object'},
    ...(id==='gpt-api'?{max_completion_tokens:4096,store:false}:{max_tokens:4096})
  }
  let response,data
  try{
    response=await fetch(provider.url,{
      method:'POST',redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout,
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+secret(id)},
      body:JSON.stringify(body)
    })
    if(response.ok)data=await response.json()
    else await response.body?.cancel()
  }catch{
    // Never include server response bodies, raw transport errors or abort reasons in reports.
    if(signal?.aborted)throw Error(label+' 请求已取消')
    if(timeout.aborted)throw Error(label+' 请求超时')
    throw Error(label+(response?' 返回内容不完整或格式有误':' 连接失败，请检查网络或重定向'))
  }
  if(!response.ok)throw httpError(label,response.status)
  const choice=data?.choices?.[0],text=choice?.message?.content
  if(choice?.finish_reason==='length')throw Error(label+' 输出被截断，请缩小任务范围')
  if(choice?.finish_reason!=='stop'||choice.message?.refusal||typeof text!=='string'||!text.trim()){
    throw Error(label+' 未返回完整文本')
  }
  const reported=typeof data.model==='string'&&/^[\w./:-]{1,160}$/.test(data.model)&&!data.model.includes(secret(id))?data.model:undefined
  return {text,usage:readUsage(data.usage??{}),model:reported}
}

module.exports={ids,describe,request,configure}
