'use strict'
// Dropbox zxcvbn 4.4.2, bundled locally. Do not log or persist estimator results.
function estimatePassword(...args){
  const estimate=typeof module==='undefined'?window.zxcvbn:require('./vendor/zxcvbn.js')
  return estimate(...args)
}
function passwordReport(value,username=''){
  const raw=String(value||'').trim(),chars=Array.from(raw)
  const weak=message=>({level:0,message})
  if(chars.length<8||raw.length>128)return weak('密码需为 8 至 128 位，首尾空格不计入最短长度')
  const s=raw.normalize('NFKC').toLowerCase(),name=username.trim().normalize('NFKC').toLowerCase()
  if(name.length>=3&&s.includes(name))return weak('请避开账户名')
  if(s.length>256)return weak('请减少特殊组合字符')
  // An occasional edit to a second copy must not count as an independent secret.
  let base=raw
  for(let n=1;n*2<=chars.length;n++){
    const tail=chars.length%n
    if(tail>1&&n-tail>1)continue
    let changes=0
    for(let j=n;j<chars.length&&changes<2;j++)if(chars[j]!==chars[j%n])changes++
    if(changes===0||changes===1&&n>=4){base=chars.slice(0,n).join('');break}
  }
  const repeated=base!==raw
  const score=estimatePassword(base,[name,'harness'].filter(Boolean)).score
  if(score<2)return weak(repeated?'重复片段容易猜到，请加入独立的新内容':'密码容易猜到，请避开常用词、日期和连续字符')
  const level=score>=3?2:1
  return {level,message:(level===2?'较强':'适中')+(repeated?' · 检测到重复或近似重复，按基础片段评估':level===1?' · 可用，建议再增加几个不相关的字符':' · 请勿与其他账户共用')}
}
function passwordStrength(value,name){return passwordReport(value,name).level}
if(typeof module!=='undefined')module.exports={passwordStrength,passwordReport}
