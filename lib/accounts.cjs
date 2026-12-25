'use strict'
const {DatabaseSync}=require('node:sqlite')
const {scrypt,randomBytes,randomUUID,timingSafeEqual,createHash}=require('node:crypto')
const derive=require('node:util').promisify(scrypt)
const path=require('node:path'),fs=require('node:fs')
const {subkey,seal,open}=require('./crypto.cjs')
const {migrate,retire,vaultPath}=require('./vault.cjs')
const {passwordReport}=require('../desktop/password.js')
const options={N:32768,r:8,p:3,maxmem:64*1024*1024}
function credentials(arg,strong=false){
  const name=typeof arg?.name==='string'?arg.name.normalize('NFKC').trim():''
  if(!/^[\p{L}\p{N}_. -]{1,24}$/u.test(name))throw Error('账户名限 1 至 24 个字，可用中英文、数字、空格、点、横线或下划线')
  const password=arg.password
  if(typeof password!=='string'||password.length>128||password.trim().length<8)throw Error('请输入 8 至 128 位密码')
  if(strong){const report=passwordReport(password,name);if(!report.level)throw Error(report.message)}
  return {name,key:name.toLowerCase(),password}
}
const recoveryKey=code=>createHash('sha256').update('Harness recovery v1/'+String(code||'').replace(/[\s-]/g,'').toUpperCase()).digest()
const verifyKey=key=>subkey(key,'verify')
const DAY=86400000
function lifetime(days=30){
  if(!Number.isInteger(days)||days<1||days>365)throw Error('有效期请填写 1 至 365 之间的整数')
  return days
}
class Accounts{
  constructor(root,safe,now=Date.now,verifyFingerprint){
    this.verifyFingerprint=verifyFingerprint
    this.now=now
    this.root=root;this.safe=safe
    this.db=new DatabaseSync(path.join(root,'harness.sqlite'))
    this.db.exec('PRAGMA busy_timeout=4000;PRAGMA secure_delete=ON;PRAGMA trusted_schema=OFF;CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,username TEXT UNIQUE NOT NULL,display TEXT NOT NULL,salt BLOB NOT NULL,verifier BLOB NOT NULL);CREATE TABLE IF NOT EXISTS vaults(id TEXT PRIMARY KEY,file TEXT NOT NULL,wrapped BLOB NOT NULL,recovery BLOB,saved BLOB)')
    this.db.exec('CREATE TABLE IF NOT EXISTS fingerprints(id TEXT PRIMARY KEY,token BLOB NOT NULL,days INTEGER NOT NULL,remember INTEGER NOT NULL)')
    this.db.exec('CREATE TABLE IF NOT EXISTS reopen(slot INTEGER PRIMARY KEY,token BLOB NOT NULL);CREATE TABLE IF NOT EXISTS manual_login(id TEXT PRIMARY KEY)')
    this.configured=!!this.db.prepare('SELECT 1 FROM accounts LIMIT 1').get()
    this.user=null;this.changing=false;this.active=0
    this.attempts=0;this.retryAt=0;this.generation=0
  }
  issue(id,k,days,issued=this.now()){
    if(!this.safe?.isEncryptionAvailable())throw Error('系统凭据保护不可用，请取消记住密码')
    days=lifetime(days)
    const saved=this.safe.encryptString(JSON.stringify({v:1,id,issued,days,key:k.toString('base64')}))
    return {saved,issued,days,expires:issued+days*DAY}
  }
  async touch(){
    if(!this.verifyFingerprint||await this.verifyFingerprint()!==true)throw Error('未通过本机指纹验证')
  }
  async biometricKey(row){
    const fp=this.db.prepare('SELECT * FROM fingerprints WHERE id=?').get(row.id)
    if(!fp)throw Error('请先用密码登录并绑定指纹')
    await this.touch()
    const current=this.db.prepare('SELECT * FROM fingerprints WHERE id=?').get(row.id)
    if(!current||!Buffer.from(current.token).equals(fp.token))throw Error('指纹绑定已变化，请重试')
    let k
    try{
      const data=JSON.parse(this.safe.decryptString(Buffer.from(fp.token)))
      k=Buffer.from(data.key,'base64')
      if(data.purpose!=='fingerprint-v1'||data.id!==row.id||k.length!==32||!timingSafeEqual(verifyKey(k),row.verifier))throw Error()
      return {k,days:lifetime(current.days),remember:!!current.remember}
    }catch{
      k?.fill(0)
      throw Error('本机指纹凭据已失效，请使用密码登录并重新绑定')
    }
  }
  readSaved(row){
    if(!row?.saved)return null
    try{
      const data=JSON.parse(this.safe.decryptString(Buffer.from(row.saved)))
      const {id,issued,days,key}=data
      const now=this.now()
      if(data.v===1&&row.id===id&&Number.isSafeInteger(issued)&&issued>0&&Number.isInteger(days)&&
          now>=issued&&now<issued+lifetime(days)*DAY){
        const k=Buffer.from(key,'base64')
        if(k.length===32&&timingSafeEqual(verifyKey(k),row.verifier))return {k,issued,days,expires:issued+days*DAY}
        k.fill(0)
      }
    }catch{}
    // Legacy saved logins have no authenticated issue date. Never infer one on upgrade.
    this.db.prepare('UPDATE vaults SET saved=NULL WHERE id=?').run(row.id)
    return null
  }
  expired(){
    if(!this.user?.expires)return false
    const now=this.now()
    return this.user.locking===true||now<this.user.issued||now>=this.user.expires
  }
  async expire(stop){
    if(!this.expired()||this.active||this.changing)return false
    this.changing=true
    try{
      this.db.prepare('UPDATE vaults SET saved=NULL WHERE id=?').run(this.user.id)
      await this.change('logout',null,stop)
      this.generation++
      this.expiredNotice=true
      return true
    }finally{this.changing=false}
  }
  status(){
    const state={configured:this.configured,owner:this.user?.id==='owner',locked:!this.user,name:this.user?.display||'',generation:this.generation}
    if(this.expired())return {configured:true,locked:true,generation:this.generation,expired:true}
    if(this.user){
      const v=this.vault(this.user.id)
      state.automatic=this.automatic(this.user.id)
      state.fingerprint=!!this.db.prepare('SELECT 1 FROM fingerprints WHERE id=?').get(this.user.id)
      state.recovery=!!v.recovery;state.saved=!!v.saved;state.cleanup=!!this.user.cleanup
      if(this.user.expires){state.days=this.user.days;state.expires=this.user.expires}
    }else{
      state.fingerprints=this.db.prepare('SELECT display FROM accounts JOIN fingerprints USING(id) ORDER BY username').all().map(r=>r.display)
      state.remembered=[]
      state.expired=!!this.expiredNotice
      const rows=this.db.prepare('SELECT id,display,verifier,saved FROM accounts JOIN vaults USING(id) WHERE saved IS NOT NULL ORDER BY username').all()
      for(const row of rows){
        const info=this.readSaved(row)
        if(!info){state.expired=true;continue}
        info.k.fill(0)
        state.remembered.push({name:row.display,expires:info.expires})
      }
    }
    return state
  }
  names(){
    if(!this.user)throw Error('请先登录')
    return this.db.prepare('SELECT display FROM accounts WHERE id<>? ORDER BY username').all(this.user.id).map(r=>r.display)
  }
  file(){
    if(!this.user||this.expired())throw Error('请先登录')
    return vaultPath(this.root,this.user.file)
  }
  vault(id){return this.db.prepare('SELECT * FROM vaults WHERE id=?').get(id)}
  automatic(id){
    return !this.db.prepare('SELECT 1 FROM manual_login WHERE id=?').get(id)
  }
  // Only a normal close can nominate an account. Never pick from the list of saved logins.
  saveForReopen(){
    const u=this.user
    if(!u?.expires||this.expired()||this.changing||!this.automatic(u.id)||!this.safe?.isEncryptionAvailable())return
    const saved=this.vault(u.id)?.saved
    if(!saved)return
    const data={purpose:'harness-reopen-v1',root:this.root,id:u.id,at:this.now(),expires:u.expires,
      binding:createHash('sha256').update(saved).digest('hex')}
    this.db.prepare('INSERT OR REPLACE INTO reopen VALUES(1,?)').run(this.safe.encryptString(JSON.stringify(data)))
  }
  async restoreOnOpen(allow=true){
    try{
      const ticket=this.db.prepare('DELETE FROM reopen WHERE slot=1 RETURNING token').get()
      if(!allow||!ticket||this.user||!this.safe?.isEncryptionAvailable())return false
      const data=JSON.parse(this.safe.decryptString(Buffer.from(ticket.token)))
      const {id,at,expires}=data,now=this.now()
      if(data.purpose!=='harness-reopen-v1'||data.root!==this.root||!Number.isSafeInteger(at)||now<at||
          !Number.isSafeInteger(expires)||now>=expires||!this.automatic(id))return false
      const row=this.db.prepare('SELECT display,saved FROM accounts JOIN vaults USING(id) WHERE id=?').get(id)
      if(!row?.saved||data.binding!==createHash('sha256').update(row.saved).digest('hex'))return false
      await this.change('useSaved',{name:row.display},async()=>{},data)
      this.generation++
      return true
    }catch{return false}
  }
  wrong(message='账户名或密码不正确'){
    if(++this.attempts>=5)this.retryAt=Date.now()+15000
    throw Error(message)
  }
  async check(password,row,v){
    if(typeof password!=='string'||password.length>128)this.wrong()
    const k=await derive(password,row?.salt||randomBytes(16),32,options)
    if(!row||!timingSafeEqual(v?verifyKey(k):k,row.verifier))this.wrong('账户名或密码不正确')
    return k
  }
  async rewrap(id,master,fields,reset){
    const {name,key,password}=credentials(fields,reset||!!fields.newPassword)
    if(this.db.prepare('SELECT 1 FROM accounts WHERE username=? AND id<>?').get(key,id))throw Error('此账户名已使用')
    const salt=randomBytes(16),k=await derive(password,salt,32,options)
    this.transaction(()=>{
      this.db.prepare('DELETE FROM fingerprints WHERE id=?').run(id)
      this.db.prepare('UPDATE accounts SET username=?,display=?,salt=?,verifier=? WHERE id=?').run(key,name,salt,verifyKey(k),id)
      this.db.prepare('UPDATE vaults SET wrapped=?,saved=NULL,recovery=CASE WHEN ? THEN NULL ELSE recovery END WHERE id=?').run(seal(subkey(k,'wrap'),master,id),Number(reset),id)
    })
    return name
  }
  transaction(fn){
    this.db.exec('BEGIN IMMEDIATE')
    try{fn();this.db.exec('COMMIT')}catch(e){this.db.exec('ROLLBACK');throw e}
  }
  async change(action,arg,stop,reopen){
    if(action==='logout'){
      if(!this.user)throw Error('当前未登录')
      await stop();this.master.fill(0);this.master=null;this.user=null;return
    }
    if(Date.now()<this.retryAt)throw Error('请稍后再试')
    if(['updateProfile','recoveryCode','setFingerprint','removeFingerprint','setRemember','forgetPassword'].includes(action)){
      if(!this.user)throw Error('请先登录')
      const id=this.user.id
      if(action==='removeFingerprint'&&arg?.confirmRemoval!==true)throw Error('请明确确认解除 Windows Hello 绑定')
      if(action==='forgetPassword'){
        this.transaction(()=>{
          this.db.prepare('UPDATE vaults SET saved=NULL WHERE id=?').run(id)
          this.db.prepare('UPDATE fingerprints SET remember=0 WHERE id=?').run(id)
        })
        return
      }
      const row=this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id)
      const verified=await this.check(arg.password,row,this.vault(id))
      try{
        if(action==='removeFingerprint'){
          if(this.expired())throw Error('登录已过期，请重新登录')
          this.db.prepare('DELETE FROM fingerprints WHERE id=?').run(id)
          return
        }
        if(action==='setFingerprint'){
          if(!this.safe?.isEncryptionAvailable())throw Error('Windows 凭据保护不可用')
          await this.touch()
          if(this.expired())throw Error('登录已过期，请重新登录')
          const token=this.safe.encryptString(JSON.stringify({purpose:'fingerprint-v1',id,key:verified.toString('base64')}))
          this.db.prepare('INSERT OR REPLACE INTO fingerprints VALUES(?,?,?,?)').run(id,token,this.user.days||30,Number(!!this.vault(id).saved))
          return
        }
        if(action==='setRemember'){
          const {saved,...times}=this.issue(id,verified,arg.days)
          this.transaction(()=>{
            this.db.prepare('UPDATE vaults SET saved=? WHERE id=?').run(saved,id)
            this.db.prepare('UPDATE fingerprints SET remember=1,days=? WHERE id=?').run(times.days,id)
            if(arg.automatic===false)this.db.prepare('INSERT OR IGNORE INTO manual_login VALUES(?)').run(id)
            if(arg.automatic===true)this.db.prepare('DELETE FROM manual_login WHERE id=?').run(id)
          })
          Object.assign(this.user,times)
          return
        }
      }finally{verified.fill(0)}
      if(action==='recoveryCode'){
        const code=randomBytes(20).toString('hex').toUpperCase().match(/.{4}/g).join('-')
        this.db.prepare('UPDATE vaults SET recovery=? WHERE id=?').run(seal(recoveryKey(code),this.master,'recovery/'+id),id)
        return code
      }
      const display=await this.rewrap(id,this.master,{...arg,password:arg.newPassword||arg.password},false)
      // Profile changes authenticate again and revoke the old saved session.
      this.user={id,file:this.user.file,display,cleanup:this.user.cleanup}
      return
    }
    const create=action==='register',switching=action==='switchAccount',reset=action==='resetPassword',saved=action==='useSaved',finger=action==='fingerprintLogin'
    if(switching&&!this.user||create&&this.configured&&!this.user)throw Error('请先登录')
    if(!create&&!switching&&this.user)throw Error('请先退出当前账户')
    const {name,key,password}=credentials(saved||finger?{...arg,password:'placeholder'}:arg,create||reset)
    const row=this.db.prepare('SELECT * FROM accounts WHERE username=?').get(key)
    if(create&&row)throw Error('此账户名已使用')
    const id=create?(this.configured?randomUUID():'owner'):row?.id
    if(id&&id!=='owner'&&!/^[0-9a-f-]{36}$/.test(id))throw Error('账户标识异常')
    const v=id&&this.vault(id)
    let k,master,info
    const salt=v?row.salt:randomBytes(16)
    if(reset){
      try{master=open(recoveryKey(arg.code),v.recovery,'recovery/'+id)}catch{this.wrong('恢复码或账户名不正确')}
      try{await this.rewrap(id,master,{...arg,name:row.display},true)}
      finally{master.fill(0)}
      return
    }
    try{
      let fp
      if(finger){
        if(!v)throw Error('未绑定指纹')
        fp=await this.biometricKey(row)
        k=fp.k
      }else if(saved){
        info=this.readSaved(v&&{...v,verifier:row.verifier})
        if(!info)this.wrong('快捷登录已失效，请重新输入密码')
        k=info.k
      }else k=create?await derive(password,salt,32,options):await this.check(password,row,v)
      // Legacy verifiers may still exist in old backups. Never use them as wrapping keys.
      if(row&&!v){k.fill(0);k=await derive(password,salt,32,options)}
      if(switching&&id===this.user.id)throw Error('已在当前账户')
      const remember=finger?fp.remember:arg.remember===true&&!saved
      if(remember)info=this.issue(id,k,finger?fp.days:arg.days)
      else if(finger){
        const issued=this.now()
        info={issued,days:fp.days,expires:issued+fp.days*DAY}
      }
      const token=info?.saved??null
      master=v?open(subkey(k,'wrap'),v.wrapped,id):randomBytes(32)
      let file=v?.file
      if(v){
        if(!fs.lstatSync(vaultPath(this.root,file)).isFile())throw Error('找不到加密工作区')
        const check=new DatabaseSync(vaultPath(this.root,file),{readOnly:true})
        try{if(open(subkey(master,'rows'),check.prepare('SELECT value FROM marker').get().value,'check').toString()!=='Harness')throw Error('工作区损坏')}finally{check.close()}
      }
      await stop()
      if(!v){
        file=await migrate(this.root,id,master)
        this.transaction(()=>{
          if(create)this.db.prepare('INSERT INTO accounts VALUES(?,?,?,?,?)').run(id,key,name,salt,verifyKey(k))
          else this.db.prepare('UPDATE accounts SET salt=?,verifier=? WHERE id=?').run(salt,verifyKey(k),id)
          this.db.prepare('INSERT INTO vaults VALUES(?,?,?,NULL,?)').run(id,file,seal(subkey(k,'wrap'),master,id),token)
        })
      }else if(saved){
        // Renew only the authenticated lifetime, after the workspace has been verified.
        // A concurrent revocation or a crossed deadline must not turn into a fresh login.
        const now=this.now()
        if(now<info.issued||now>=info.expires){
          this.db.prepare('UPDATE vaults SET saved=NULL WHERE id=? AND saved=?').run(id,v.saved)
          this.wrong('快捷登录已失效，请重新输入密码')
        }
        if(reopen&&(id!==reopen.id||info.expires!==reopen.expires||now<reopen.at))throw Error('请重新登录')
        info=this.issue(id,k,info.days,now)
        const updated=this.db.prepare('UPDATE vaults SET saved=? WHERE id=? AND saved=?').run(info.saved,id,v.saved)
        if(!updated.changes)this.wrong('快捷登录已失效，请重新输入密码')
      }else this.transaction(()=>{
        this.db.prepare('UPDATE vaults SET saved=? WHERE id=?').run(token,id)
        if(!finger)this.db.prepare('UPDATE fingerprints SET remember=?,days=COALESCE(?,days) WHERE id=?').run(Number(remember),info?.days??null,id)
      })
      this.expiredNotice=false
      this.configured=true
      this.master?.fill(0);this.master=master
      this.user={id,file,display:row?.display||name}
      if(info)Object.assign(this.user,{issued:info.issued,days:info.days,expires:info.expires})
      try{retire(this.root,id,this.db)}catch{this.user.cleanup=true}
    }finally{
      k?.fill(0)
      if(master!==this.master)master?.fill(0)
    }
  }
  async dispatch(action,arg,generation,run,stop){
    if(this.changing)throw Error('正在切换账户，请稍候')
    if(action==='session')return this.status()
    if(this.expired()&&action!=='logout')throw Error('登录已过期，请重新输入密码')
    if(generation!==this.generation)throw Error('登录状态已变化，请重新打开应用')
    if(['register','login','logout','switchAccount','updateProfile','resetPassword','recoveryCode','setFingerprint','removeFingerprint','setRemember','forgetPassword','useSaved','fingerprintLogin'].includes(action)){
      if(this.active)throw Error('请等待当前操作完成后再切换账户')
      this.changing=true
      try{
        const code=await this.change(action,arg,stop)
        if(!['recoveryCode','setFingerprint','removeFingerprint','setRemember','forgetPassword'].includes(action))this.generation++
        if(action!=='logout')this.attempts=this.retryAt=0
        return code?{...this.status(),code}:this.status()
      }finally{this.changing=false}
    }
    if(!this.user)throw Error('请先登录')
    if(action==='accountNames')return this.names()
    this.active++
    try{
      const data=await run(action,arg)
      if(this.expired())throw Error('登录已过期，请重新输入密码')
      return data
    }finally{this.active--}
  }
}
module.exports={Accounts}

