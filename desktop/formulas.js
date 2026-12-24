'use strict'
// Parse before Markdown escapes. Sanitize first, then typeset only known tokens.
function mathMarkdown(parser){
  const expressions=[]
  const pairs=[['$$','$$'],['\\[','\\]'],['\\(','\\)'],['$','$']]
  function token(src){
    const pair=pairs.find(([open])=>src.startsWith(open))
    if(!pair)return
    const [open,close]=pair,display=open==='$$'||open==='\\['
    if(open==='$'&&/^\$\s/.test(src))return
    let end=open.length
    while((end=src.indexOf(close,end))>=0){
      let slashes=0
      for(let i=end-1;i>=0&&src[i]==='\\';i--)slashes++
      if(slashes%2){end+=close.length;continue}
      const body=src.slice(open.length,end)
      if(!body.trim()||body.length>8192||(!display&&body.includes('\n')))return
      if(open==='$'&&(/\s$/.test(body)||/\d/.test(src[end+1]||'')))return
      return {type:'sgMath',raw:src.slice(0,end+close.length),body,display}
    }
  }
  function renderer(t){
    return '<span data-eq="'+(expressions.push(t)-1)+'"></span>'
  }
  parser.use({extensions:[{
    name:'sgMath',level:'inline',start:src=>src.search(/\$|\\[\[(]/),tokenizer:token,renderer
  },{
    name:'sgDisplay',level:'block',start:src=>src.search(/^(?:\$\$|\\\[)/m),
    tokenizer(src){
      if(!src.startsWith('$$')&&!src.startsWith('\\['))return
      const t=token(src)
      if(t&&/^[ \t]*(?:\n|$)/.test(src.slice(t.raw.length)))return {...t,type:'sgDisplay'}
    },renderer
  }]})
  return {
    parse(text){expressions.length=0;return parser.parse(text)},
    render(fragment){
      for(const el of fragment.querySelectorAll('span[data-eq]')){
        const t=expressions[Number(el.dataset.eq)]
        el.removeAttribute('data-eq')
        if(!t)continue
        try{
          katex.render(t.body,el,{displayMode:t.display,trust:false,strict:'ignore',throwOnError:true,maxSize:20,maxExpand:500})
          el.className=t.display?'mathBlock':'mathInline'
        }catch{el.textContent=t.raw;el.className='mathInvalid';el.title='公式尚未闭合或包含不支持的命令'}
      }
      expressions.length=0
    }
  }
}
// Simpson on [0,T], T=512π, then integrate the tail by parts. After
// 1/T - 2/T³ the absolute remainder is <=2/T³. |sinc''''|<=1/5.
let sincEstimate
function checkIntegral(prompt,answer){
  // Normalize only known forms before checking the full expression.
  if(!/\\(?:d?frac)\s*\{\s*\\sin\s*(?:x|\(x\)|\{x\})\s*\}\s*\{x\}|\\sin\s*(?:x|\(x\))\s*\/\s*x/.test(prompt))return
  const normalized=prompt.replace(/\\dfrac/g,'\\frac').replace(/\\[()[\]]|\\(?:,|!|;|left|right)|[\s{}()$]/g,'')
  if(!/^(?:请|帮我|求|解|计算|完成|一下|的值|定积分|下列|这个|积分|如下|[：:，,])*\\int_0\^\+?\\infty(?:\\frac\\sinxx|\\sinx\/x)(?:(?:\\mathrm)?dx)?[。?？]?$/.test(normalized))return
  if(sincEstimate==null){
    const t=512*Math.PI,n=131072,h=t/n
    let sum=1+Math.sin(t)/t
    for(let i=1;i<n;i++)sum+=(i%2?4:2)*Math.sin(i*h)/(i*h)
    sincEstimate=h*sum/3+1/t-2/t**3
  }
  const claimed=answer.match(/(?:结果(?:为|是)|答案(?:为|是)|[=≈]|\\approx)\s*[\s$\\(【:：]*(-?\d+\.\d{5,})(?![\dEe]|\s*[-+*/])/g)?.at(-1)
  const value=claimed?Number(claimed.match(/-?\d+\.\d+$/)[0]):null
  const symbolic=/(?:=|结果为|答案为)\s*(?:\\boxed\{)?\s*(?:\\frac\{\\pi\}\{2\}|\\pi\s*\/\s*2)(?=\s*(?:$|[。.,，$}；]|\\(?:approx|end|\)|\])))/.test(answer)
  const comparison=value??(symbolic?Math.PI/2:null)
  const ok=comparison!==null&&Math.abs(comparison-sincEstimate)<0.00001
  return {title:ok?'数值核对一致':comparison===null?'已算出参考值':'数值待复核',
    detail:'本机独立计算 '+sincEstimate.toFixed(8)+(comparison===null?'，未识别可比较结果':'，回答中识别到 '+comparison.toFixed(8))+'。对 sin(x)/x 在 0 至 512π 上做辛普森积分并补偿余项，比较容差 0.00001。只核对数值，不验证推导。'}
}
if(typeof module!=='undefined')module.exports={mathMarkdown,checkIntegral}
