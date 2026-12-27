'use strict'
// Coalesce only adjacent edits of the same draft. The request stays pending
// until the actual write finishes. Reads, deletes and thread changes flush
// synchronously into the same FIFO as ordinary operations.
function draftBuffer(send,{quiet=300,limit=1500}={}){
  let pending
  function flush(){
    const job=pending
    if(!job)return
    pending=null
    clearTimeout(job.idle)
    clearTimeout(job.deadline)
    try{job.resolve(send(job.data))}
    catch(error){job.reject(error)}
  }
  function edit(key,data){
    if(pending&&pending.key!==key)flush()
    if(!pending){
      const job={key,data}
      job.promise=new Promise((resolve,reject)=>{job.resolve=resolve;job.reject=reject})
      job.deadline=setTimeout(flush,limit)
      pending=job
    }
    pending.data=data
    clearTimeout(pending.idle)
    pending.idle=setTimeout(flush,quiet)
    return pending.promise
  }
  return {edit,flush,get pending(){return !!pending}}
}
module.exports={draftBuffer}
