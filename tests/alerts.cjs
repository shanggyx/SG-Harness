'use strict'
const assert=require('node:assert/strict')
const {EventEmitter}=require('node:events')
const {alerts}=require('../lib/alerts.cjs')
const id=require('node:crypto').randomUUID()
let latest,focused=true,sent,flashed=false,minimized=false
class Notification extends EventEmitter {
  static isSupported(){return true}
  constructor(opts){super();this.opts=opts}
  show(){latest=this}
  close(){this.closed=true;this.emit('close')}
}
const win={isFocused:()=>focused,isDestroyed:()=>false,isMinimized:()=>minimized,isVisible:()=>true,
  flashFrame:()=>{flashed=true},restore:()=>{minimized=false},show(){},focus(){focused=true},setOverlayIcon(){},
  webContents:{send:(channel,msg)=>{sent={channel,msg}}}}
const {handle,clear}=alerts({Notification},()=>win,false)
assert.equal(handle({kind:'reply',id}),false)
assert.equal(handle({kind:'reply',id:'invalid',covered:true}),false)
assert.equal(handle({kind:'review',id,covered:true}),true)
const review=latest
assert.equal(handle({kind:'question',id,covered:true,answer:'private text'}),true)
assert.match(latest.opts.title,/等待你回答/)
assert.doesNotMatch(JSON.stringify(latest.opts),/private text|审批/)
focused=false
assert.equal(handle({kind:'reply',id,prompt:'private text'}),true)
assert.ok(review.closed)
assert.equal(JSON.stringify(latest.opts).includes('private text'),false)
review.emit('click')
assert.equal(sent,undefined)
minimized=true
latest.emit('click')
assert.deepEqual(sent,{channel:'update',msg:{event:'notice.open',data:{id}}})
assert.ok(focused&&!minimized)
handle({kind:'paused',id,covered:true})
latest.emit('failed')
assert.ok(flashed)
handle({kind:'due',id,covered:true})
handle({kind:'read',id})
assert.ok(latest.closed)
handle({kind:'reply',id,covered:true})
clear()
assert.ok(latest.closed)
console.log('PASS background notices, foreground suppression, privacy, focus, click routing and cleanup')
