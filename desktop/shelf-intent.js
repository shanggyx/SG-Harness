'use strict'
;((scope)=>{
 const patterns={
  stop:/(?<!能)不能|不(?:要|用|许|想|准|必|执行|动|改|写|删|整理)|先不|切勿|严禁|别|取消|等一下|等会|暂停|只读|不要操作|不要动|只给|仅供|请勿|无需|禁止|暂缓|原样保留|先看看|\b(?:cancel|stop|do not|don['’]t|never|only suggest|read.only|without|hold off)\b/i,
  action:/删除|删掉|删了|移除|清理|清空|收拾|整理|归类|归档|归置|分门别类|分组放|分类存|按.{0,10}(?:分类|分目录|分文件夹|放进|排列)|移到回收站|\b(?:put|arrange|move|split|separate)\b.{1,62}\b(?:into|by)\b.{0,30}\b(?:folders?|directories|dates?|types?|extensions?)\b|\b(?:sort|organize|organise|group|trash|remove|delete|tidy up|clean up)\b/i,
  object:/文件(?:夹)?|目录|下载目录|桌面(?:上|的)|照片|文档|截图|图片|视频|压缩包|附件|音频|[a-z]:[\\/]|[.](?:md|txt|pdf|png|jpe?g|csv|docx|xlsx|mp4|mp3|zip|rar|7z)\b|\b(?:folders?|files?|directory|directories|photos?|documents?|downloads?|desktop)\b/i
 }
 function intent(input){
  const source=String(input||'').normalize('NFKC').trim()
  const t=source.replace(/「[^」\n]*」|“[^”\n]*”|『[^』\n]*』|《[^》\n]*》|"[^"\n]*"/g,' ')
  if(!t||source.length>750||patterns.stop.test(source))return null
  const explicit=/^\/(?:整理|organize|remove|移除)(?:\s|$)/i.test(t)
  if(!explicit){
   if(!patterns.action.test(t)||!patterns.object.test(t))return null
   if(/原文|概括|翻译|总结|帮我写|解释|如何|怎么|教程|方案|写成|整理出|整理成|列出|查找|能否|实现|编写|开发|重构|代码|模块|项目|函数|逻辑|报告|脚本|功能|建议|任务|[?？]|\b(?:help me write|how|code|review|suggest|explain)\b/i.test(t))return null
   if(/所在(?:目录|位置|路径)|定位到|删除(?:日志|记录|说明|报告|清单|手册|历史|指南|计划)|^(?:启动|打开|定位)|(?:文件|文档|资料)(?:里|中|的内容)/.test(t))return null
  }
  const mode=/删除|删掉|删了|移除|清空|回收站|\b(?:trash|remove|delete)\b/i.test(t)?'trash':
    /按月|时间|月份|日期|\b(?:months?|dates?|dated)\b/i.test(t)?'month':/扩展名|后缀|格式|\bextension/i.test(t)?'ext':'type'
  return {mode,title:mode==='trash'?'可恢复移除':'整理文件',message:'在本机选择文件夹、勾选文件并预览。确认前不会移动文件。'}
 }
 const api=Object.freeze({intent})
 if(typeof module!=='undefined')module.exports=api
 else scope.ShelfIntent=api
})(globalThis)
