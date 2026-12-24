'use strict'
// Windows SDK UserConsentVerifierInterop.h, asyncinfo.h, windows.security.credentials.ui.h.
// Use the foreground Electron window as the parent of the system-owned verification UI.
const path=require('node:path')
const koffi=require('koffi')
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const unary=koffi.proto('int HelloUnary(void *)')
const output=koffi.proto('int HelloOutput(void *, void *)')
const query=koffi.proto('int HelloQuery(void *, void *, void *)')
const request=koffi.proto('int HelloRequest(void *, void *, void *, void *, void *)')
function invoke(obj,slot,proto,...args){
  const table=koffi.decode(obj,'void *')
  return koffi.call(koffi.decode(table,slot*koffi.sizeof('void *'),'void *'),proto,obj,...args)
}
function check(hr){
  if(hr<0)throw Error('Windows Hello 调用失败（0x'+(hr>>>0).toString(16).toUpperCase()+'）')
}
function result(value){
  if(value===0)return true
  const errors=['','设备不支持 Windows Hello','请先在 Windows 登录选项中设置 Windows Hello','系统策略禁用了 Windows Hello','Windows Hello 正忙，请稍后重试','验证次数过多，请稍后重试','已取消 Windows Hello 验证']
  throw Error(errors[value]||'Windows Hello 未通过验证')
}
async function verifyHello(win,signal){
  if(!win?.isFocused()||signal?.aborted)throw Error('请在Harness窗口内开始验证')
  const base=koffi.load(path.join(process.env.SystemRoot,'System32','combase.dll'))
  const init=base.func('int RoInitialize(int)')(0)
  if((init>>>0)!==0x80010106)check(init) // RPC_E_CHANGED_MODE means COM already initialized.
  const strings=[],objects=[]
  const ref=fn=>{
    const b=Buffer.alloc(koffi.sizeof('void *'))
    check(fn(b))
    const obj=koffi.decode(b,'void *')
    if(!obj)throw Error('Windows Hello 接口不可用')
    objects.push(obj)
    return obj
  }
  function hstring(text){
    const b=Buffer.alloc(koffi.sizeof('void *'))
    check(base.func('int WindowsCreateString(str16,uint32,void *)')(text,text.length,b))
    const str=koffi.decode(b,'void *')
    strings.push(str)
    return str
  }
  try{
    const name=hstring('Windows.Security.Credentials.UI.UserConsentVerifier')
    const message=hstring('请验证身份以使用Harness Harness')
    // IIDs in native GUID layout. IAsyncOperation<UserConsentVerificationResult>.
    const interop=Buffer.from('c350e039744e1a448dc0b81104df949c','hex')
    const operation=Buffer.from('fd6f59fd18238f559dbed21df43764a5','hex')
    const asyncInfo=Buffer.from('3600000000000000c000000000000046','hex')
    const factory=ref(b=>base.func('int RoGetActivationFactory(void *,void *,void *)')(name,interop,b))
    const hwnd=koffi.decode(win.getNativeWindowHandle(),'void *')
    const op=ref(b=>invoke(factory,6,request,hwnd,message,operation,b))
    const info=ref(b=>invoke(op,0,query,asyncInfo,b))
    const until=Date.now()+60000
    const status=Buffer.alloc(4),value=Buffer.alloc(4,255)
    for(;;){
      if(signal?.aborted||win.isDestroyed()||Date.now()>=until){
        invoke(info,9,unary)
        throw Error('Windows Hello 验证已取消或超时')
      }
      check(invoke(info,7,output,status))
      if(status.readInt32LE()!==0)break
      await sleep(80)
    }
    if(status.readInt32LE()===2)throw Error('已取消 Windows Hello 验证')
    if(status.readInt32LE()!==1)throw Error('Windows Hello 验证异常，请重试')
    check(invoke(op,8,output,value))
    return result(value.readInt32LE())
  }finally{
    for(const obj of objects.reverse())invoke(obj,2,unary)
    for(const str of strings)base.func('int WindowsDeleteString(void *)')(str)
    if(init>=0)base.func('void RoUninitialize()')()
  }
}
module.exports={verifyHello,result}

