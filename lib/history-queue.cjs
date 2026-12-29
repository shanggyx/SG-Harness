'use strict'
const {parentPort,Worker,workerData}=require('node:worker_threads')
const {draftBuffer}=require('./draft-buffer.cjs')
const {subkey}=require('./crypto.cjs')

// Never send the account master key to the worker. The history subkey is
// valid only for this one job, and the same vault codec is used for all rows.
if(workerData?.sgHistory===true&&parentPort){
  const {historyWithKey}=require('./vault.cjs')
  parentPort.on('message',({file,key,data})=>{
    try{
      const value=historyWithKey(file,Buffer.from(key.buffer,key.byteOffset,key.byteLength),data)
      parentPort.postMessage({value})
    }catch(err){parentPort.postMessage({error:err.message||'无法读写会话记录'})}
    finally{key.fill(0)}
  })
}

function historyQueue(){
  let worker,current,tail=Promise.resolve()
  const outstanding=new Set()
  const drafts=draftBuffer(enqueue)
  function open(){
    if(worker)return worker
    const w=new Worker(__filename,{workerData:{sgHistory:true}})
    function stopped(error){
      if(worker!==w)return
      worker=null
      if(current){current.reject(error);current=null}
    }
    w.on('error',stopped)
    w.on('exit',()=>stopped(Error('会话存储进程已退出，请重试')))
    w.on('message',({value,error})=>{
      if(w!==worker||!current)return
      const job=current
      current=null
      if(error)job.reject(Error(error))
      else job.resolve(value)
    })
    worker=w
    return w
  }
  function execute(account,data){
    return new Promise((resolve,reject)=>{
      const w=open(),file=account.file()
      const key=subkey(account.master,'history')
      try{
        w.postMessage({file,key,data})
        current={resolve,reject}
      }finally{key.fill(0)}
    })
  }
  function enqueue({account,data,remap}){
    const work=tail.then(async()=>{
      const value=await execute(account,data)
      if(!remap||data.value!==undefined)return value
      // A remapped read and its write-back must stay ahead of a later edit.
      const mapped=remap(value)
      if(mapped!==value)await execute(account,{name:data.name,value:mapped})
      return mapped
    }).finally(()=>{outstanding.delete(work)})
    outstanding.add(work)
    tail=work.catch(()=>{})
    return work
  }
  function request(account,data,remap){
    const job={account,data,remap}
    if(/^draft-[a-f0-9-]{36}$/.test(data?.name)&&typeof data.value==='string'&&
      data.value.length<=16000000&&Object.keys(data).length===(data.project?3:2)){
      const key=account.generation+'/'+account.user.id+'/'+data.name
      // Erasing a draft after sending must never be delayed past the send.
      if(data.value!=='[]')return drafts.edit(key,job)
    }
    drafts.flush()
    return enqueue(job)
  }
  return {
    request,
    flush:drafts.flush,
    get busy(){return drafts.pending||outstanding.size>0},
    drain(){drafts.flush();return Promise.all([...outstanding])},
    async close(){drafts.flush();await tail;const w=worker;worker=null;if(w)await w.terminate()}
  }
}
module.exports={historyQueue}
