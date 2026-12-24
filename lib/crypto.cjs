'use strict'
const {createCipheriv,createDecipheriv,hkdfSync,randomBytes}=require('node:crypto')
const fs=require('node:fs')
function subkey(key,label){
  return Buffer.from(hkdfSync('sha256',key,'','Harness/v1/'+label,32))
}
function seal(key,data,aad){
  const nonce=randomBytes(12)
  const c=createCipheriv('aes-256-gcm',key,nonce)
  c.setAAD(Buffer.from(aad))
  return Buffer.concat([nonce,c.update(data),c.final(),c.getAuthTag()])
}
function open(key,input,aad){
  const b=Buffer.from(input)
  if(b.length<28)throw Error('加密数据不完整')
  const d=createDecipheriv('aes-256-gcm',key,b.subarray(0,12))
  d.setAAD(Buffer.from(aad))
  d.setAuthTag(b.subarray(-16))
  return Buffer.concat([d.update(b.subarray(12,-16)),d.final()])
}
module.exports={subkey,seal,open}
