'use strict'
// Run with electron tests/hello-desktop.cjs after building the unpacked app.
// Use a throwaway smoke profile. Only replace the OS verification prompt.
const {app}=require('electron')
const assert=require('node:assert/strict')
const path=require('node:path')
if(app.isPackaged)throw Error('Test runner requires development Electron')
const root=path.resolve(__dirname,'..','dist','SG Harness','resources','app')
app.setAppPath(root)
process.argv.push('--smoke')
let approved=false,requests=0
require(path.join(root,'lib/hello.cjs')).verifyHello=async()=>{requests++;return approved}
const smoke=path.join(root,'desktop/smoke.cjs')
require(smoke)
require.cache[smoke].exports=async(win,home)=>{
  assert.equal(path.dirname(home),path.join(root,'.smoke'))
  const run=js=>win.webContents.executeJavaScript(js)
  const wait=async js=>{
    const until=Date.now()+30000
    while(Date.now()<until){
      if(await run('Boolean('+js+')'))return
      await new Promise(resolve=>setTimeout(resolve,100))
    }
    throw Error('Timeout: '+js)
  }
  await wait("document.querySelector('#credentials')")
  await run("const f=document.querySelector('#credentials');f.elements.name.value='Alex';f.elements.password.value=f.elements.repeat.value='Test-Demo!793xyz';f.requestSubmit()")
  await wait("document.querySelector('.health.ok')")
  await run("openSettings('account')")
  const row="document.querySelector('[data-do=manageHello]')"
  const form="document.querySelector('#securityForm')"
  const status=bound=>wait(row+"?.querySelector('small').textContent==='"+(bound?'已绑定':'未绑定')+"'")
  const click=async()=>run(row+".querySelector('small').click()")
  const bound=async expected=>assert.equal(await run("desk.call('session').then(s=>s.fingerprint)"),expected)
  const submit=async password=>run(form+'.elements.password.value='+JSON.stringify(password)+';'+form+'.requestSubmit()')
  const error=()=>wait("document.querySelector('#accountEditor .message')?.textContent")
  const pass='Test-Demo!793xyz'
  await status(false)
  await click()
  await submit(pass)
  await error()
  await bound(false)
  approved=true
  await submit(pass)
  await status(true)
  await bound(true)
  assert.equal(requests,2)
  console.log('PASS cancelled Hello verification, then successful binding')
  for(let i=0;i<3;i++){
    await click()
    assert(await run(row+".getAttribute('aria-expanded')==='true'&&"+form+".textContent.includes('确认解除绑定')"))
    await bound(true)
    await click()
    assert(await run("!"+form))
    await bound(true)
  }
  await click()
  await run(form+".querySelector('[data-do=close]').click()")
  await bound(true)
  await run("switchPage('general');switchPage('account')")
  await status(true)
  await run("$('config').close()")
  await run("openSettings('account')")
  await status(true)
  await bound(true)
  assert.equal(requests,2)
  console.log('PASS repeated clicks on bound status, cancel, tab change and reopen')
  await run("document.querySelector('[data-do=logout]').click()")
  await wait("document.querySelector('[data-do=fingerprintLogin]')")
  await run("document.querySelector('[data-do=fingerprintLogin]').click()")
  await wait("document.querySelector('.health.ok')")
  await run("openSettings('account')")
  await status(true)
  assert.equal(requests,3)
  console.log('PASS Hello login after reopening the settings panel and signing out')
  await click()
  await submit('wrong')
  await error()
  await bound(true)
  await status(true)
  await submit(pass)
  await status(false)
  await bound(false)
  assert.equal(requests,3)
  await run("document.querySelector('[data-do=logout]').click()")
  await wait("document.querySelector('[data-do=fingerHelp]')")
  assert(!await run("Boolean(document.querySelector('[data-do=fingerprintLogin]'))"))
  console.log('PASS wrong password preserves binding, explicit authenticated removal')
}
require(path.join(root,'main.cjs'))
