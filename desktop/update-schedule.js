'use strict'
// Track the due time independently of connectivity. Wakeups are hints, never
// requests to run early. Keep only one timer and one check, including manual checks.
function createUpdateSchedule({check,enabled,waiting,ready=()=>true}){
  const hour=3600000
  let due=Infinity,timer,running=false,disconnected=false
  function arm(){
    clearTimeout(timer)
    if(!enabled()||running||!Number.isFinite(due))return
    // Re-read wall time after sleep, even if the OS missed an online event.
    timer=setTimeout(tick,Math.min(60000,Math.max(0,due-Date.now())||60000))
  }
  async function tick(manual=false){
    if(running)return
    if(!manual&&(!enabled()||Date.now()<due))return arm()
    if(!navigator.onLine){
      if(enabled())due=0
      if(manual||!disconnected)waiting(enabled())
      disconnected=true
      return arm()
    }
    if(!manual&&!ready())return arm()
    clearTimeout(timer)
    running=true
    disconnected=false
    let ok=false
    try{ok=await check(manual)}
    finally{
      running=false
      if(!ok&&(disconnected||!navigator.onLine)){
        due=0
        if(!navigator.onLine)waiting(enabled())
        else if(enabled())due=Date.now()+1000
      }else due=Date.now()+(ok?6*hour:hour/2)
      arm()
    }
  }
  function wake(){void tick()}
  window.addEventListener('offline',()=>{if(running)disconnected=true})
  window.addEventListener('online',wake)
  window.addEventListener('focus',wake)
  document.addEventListener('visibilitychange',wake)
  return {
    start(delay=0){due=enabled()?Date.now()+delay:Infinity;wake()},
    manual(){return tick(true)},
    wake
  }
}
