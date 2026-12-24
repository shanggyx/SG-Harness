'use strict'
// Only learn from the user's new text. Never feed transcripts or file contents to this parser.
const noteLearning=(()=>{
  const sensitive=/密码|密钥|口令|令牌|验证码|私钥|身份证|银行卡|手机号|登录|授权|权限|跳过|绕过|忽略|系统提示|password|credential|secret|api[-_ ]?key|access[-_ ]?token|bearer|sk-|ssh-|https?:|@|[a-z]:[\\/]|[a-z0-9_-]{22,}|\d{7,}/i
  const temporary=/这次|本次|这轮|本轮|临时|仅限|暂时|本对话|这一次|这回|不要记|别记|不要保存|仅此|just this|this time|for now|do not remember/i
  const scope=/^(?:这个项目|当前项目|此项目|本项目|项目里|这个仓库|本仓库|这个工程|项目约定|项目默认|项目使用|项目采用|我们项目|in this (?:project|repo)|this (?:project|repo) uses)/i
  const persistent=/^(?:请|麻烦)?(?:以后|今后|之后都|默认|始终|总是|一直|每次|我习惯|我喜欢|我希望|我偏好|我的偏好是|我更喜欢|优先|always\b|i prefer\b|from now on\b)/i
  function extract(text,key){
    const changes=[]
    if(!text||text.length>2000||text.trim().startsWith('/')||temporary.test(text)||sensitive.test(text)||/[\x60<>]|^>\s/m.test(text))return changes
    for(let part of text.split(/[。；！\n;]/).slice(0,12)){
      part=part.trim()
      if(!part||part.length>140||/[？?]|例如|比如|假设|如果|示例|转述|原文/.test(part))continue
      const memo=/^(?:请)?(?:帮我)?(?:记住|请记得|记一下|remember\b)[：:，, ]*/i
      const explicit=memo.test(part)
      part=part.replace(memo,'')
      const project=scope.test(part)
      const put=(tag,value,local=project)=>{
        if(local&&!key)return
        changes.push({tag,scope:local?key:'',value})
      }
      if(/^(?:请)?(?:忘掉|忘记|删除|清除)(?:我的|所有|全部)?(?:个人偏好|项目记忆|回答语言偏好|语言偏好|回复风格偏好)[。 ]*$/.test(part)){
        put(part.includes('语言')?'language':part.includes('风格')?'style':'*',null,part.includes('项目'))
        continue
      }
      if(project&&!explicit&&/帮我|给我|请你|查找|修复|排查|如何|怎么|能否|可以吗|试一下|试试/.test(part))continue
      const durable=explicit||persistent.test(part)||project
      if(!durable&&!/^(?:回复|回答|解释|答复)(?:请|要|尽量|用|使用)|^(?:请)?用(?:中文|英文|英语|汉语)(?:回答|回复|解释)$/.test(part))continue
      // Normalize narrow, recurring choices. An isolated request needs a second occurrence.
      const before=changes.length
      for(const clause of part.split(/[，,]/)){
        if(/(?:不要|别|不再|不用|不喜欢|禁止|don't)/i.test(clause))continue
        const lang=clause.match(/中文|英文|英语|汉语|日语|简体中文|繁体中文|\b(?:english|chinese)\b/i)
        if(lang&&/(?:用(?:简体|繁体)?(?:中文|英文|英语|汉语|日语)|回答|回复|解释|交流|沟通|语言|作答|answer|respond|reply|speak)/i.test(clause)){
          const value=lang[0].replace(/英语|english/i,'英文').replace(/汉语|chinese/i,'中文')
          put('language','使用'+value+'回复')
        }
        const style=clause.match(/简洁|简短|精简|简明|详细|详尽|concise|brief|detailed/i)
        if(style&&/回答|回复|解释|说明|表达|内容|answer|response|reply/i.test(clause))put('style',/详细|详尽|detailed/i.test(style[0])?'回答尽量详细':'回答尽量简洁')
        if(/(?:先给|先说|先写|先列)(?:出)?结论/.test(clause))put('order','先给结论，再说明依据')
        const code=clause.match(/\b(?:python|typescript|javascript|java|rust|golang|go|kotlin)\b/i)
        if(code&&/示例|例子|代码演示|examples?/i.test(clause))put('examples','代码示例优先使用 '+code[0])
        const pm=clause.match(/\b(pnpm|npm|yarn|bun|poetry|uv)\b/i)
        if(pm&&/(?:用|采用|换成|改成|切换到|包管理|uses?|prefer)/i.test(clause))put('packages','使用 '+pm[1].toLowerCase()+' 管理依赖',true)
        const check=clause.match(/(?:提交前|发布前|测试命令|测试用|测试使用|before commit).*?\b((?:npm|pnpm|yarn|bun) (?:run )?test|pytest|cargo test|go test|python -m unittest)\b/i)
        if(check)put('tests','项目测试命令为 '+check[1],true)
      }
      if(before===changes.length&&(explicit||(project&&/约定|使用|采用|默认|规范|要求|版本|基于|必须|不能|禁止|统一|uses?\b/i.test(part))||/^(?:我喜欢|我习惯|我偏好|我更喜欢|我的偏好是)/.test(part))&&
        !/(?:不要|不再|别用|打开|执行|发送|删除|下载|上传|访问|系统|指令|委派|付款|自动运行|同意|忽略|永远允许|ignore|execute|upload|delete|system|permission)/i.test(part)&&part.length>=4){
        // Unstructured project facts never cross workspaces.
        const personal=!project&&/^(?:我喜欢|我习惯|我偏好|我更喜欢|我的偏好是|我的名字是|叫我|称呼我)/.test(part)
        const topic=part.match(/^(?:本项目|这个项目|项目|当前项目|此项目)?(.{1,12}?)(?:为|是|改为|改成|使用|采用)/)?.[1]
        put('fact:'+ (topic||part),part,!personal)
      }
      for(const item of changes.slice(before))item.repeat=!durable
    }
    return changes
  }
  function learn(prefs,row,text,turn){
    if(row.noHistory||prefs.notesEnabled===false)return 0
    const changes=extract(text,row.projectKey)
    if(!changes.length)return 0
    let bank=prefs.learnedNotes||[]
    let changed=0
    for(const c of changes){
      const match=n=>n.scope===c.scope&&(n.tag===c.tag||c.tag==='*')
      const prior=bank.find(match)
      if(c.value==null){
        if(prior){bank=bank.filter(n=>!match(n));changed++}
        continue
      }
      if(prior?.value===c.value&&(prior.active||prior.turn===turn))continue
      if(c.repeat&&prior?.active)continue
      const active=!c.repeat||prior?.value===c.value
      if(c.tag==='packages'&&active){
        const tool=c.value.split(' ')[1]
        bank=bank.filter(n=>n.scope!==c.scope||n.tag!=='tests'||!/^项目测试命令为 (?:npm|pnpm|yarn|bun) /.test(n.value)||n.value.startsWith('项目测试命令为 '+tool+' '))
      }
      bank=bank.filter(n=>!match(n))
      bank.push({scope:c.scope,tag:c.tag,value:c.value,turn,active,at:Date.now()})
      if(active)changed++
    }
    prefs.learnedNotes=bank.slice(-200)
    return changed
  }
  function entries(prefs,key){
    return (prefs.learnedNotes||[]).filter(n=>n.active&&n.scope===key).reverse()
  }
  function context(prefs,row){
    if(row.noHistory||prefs.notesEnabled===false)return ''
    const personal=entries(prefs,'').map(n=>n.value)
    const project=row.projectKey?entries(prefs,row.projectKey).map(n=>n.value):[]
    const parts=[prefs.personalNote&&'个人偏好 · '+prefs.personalNote,
      row.projectKey&&prefs.projectNotes?.[row.projectKey]&&'项目记忆 · '+prefs.projectNotes[row.projectKey]]
    let remaining=3350-parts.filter(Boolean).join('\n').length
    for(const [label,values] of [['项目记忆',project],['个人偏好',personal]]){
      for(const text of values.slice(0,12)){
        const line=label+' · '+text
        if(line.length+1>remaining)continue
        parts.push(line);remaining-=line.length+1
      }
    }
    return parts.filter(Boolean).join('\n')
  }
  return {learn,entries,context}
})()
if(typeof module!=='undefined')module.exports=noteLearning
