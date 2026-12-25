"""Bounded, display-only diagnostics. Never pass this data into a model prompt."""
import difflib
import json
import re
import os
from pathlib import Path

_PRIVATE = re.compile(r'''(?i)(?:^|[/\\=\s"'])(?:\.env(?:\b|$)|\.git[/\\]|\.harness[/\\]|\.ssh[/\\]|\.aws[/\\]|id_rsa\b|credentials(?:\.json)?\b|auth\.json\b|[^/\\\s]+\.(?:pem|pfx|key)\b)''')
_TOKEN = re.compile(r'''(?ix)(?:\b(?:sk-[\w-]{8,}|gh[pousr]_\w+|github_pat_\w+|AKIA[A-Z0-9]{16}|eyJ[\w-]{8,}\.[\w.-]+)|(?:authorization|bearer|--?(?:key|password|token|secret)|\b[\w-]*(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|cookie))["']?\s*(?:[:=]|\s)\s*.+|https?://\S+[@?]\S+)''')
def safe(value, limit=3600):
    if not isinstance(value,str):
        return ''
    value = re.sub(r'\x1b\[[0-9;?]*[a-zA-Z]', '', value)
    if "PRIVATE KEY-----" in value:
        return "含私钥，内容已隐藏"
    value = _TOKEN.sub('[已隐藏]', value.replace('\r\n','\n').replace('\x00',''))
    value = re.sub(r'(?i)data:[^,\s]{0,128};base64,[a-z0-9+/=_-]+', '[已隐藏附件]', value)
    if len(value)>limit:
        value=value[:limit//3]+'\n… 中间内容已截断 …\n'+value[-(limit*2//3):]
    return value

def explain(code, output, cmd):
    if code == 0:
        return ''
    rules=[
        (r"WindowsApps.*?python(?:\.exe)?[\s\S]{0,500}(?:系统无法访问|cannot access|Access is denied)", "系统无法访问 WindowsApps 中的 Python 别名。请检查项目的 Python 解释器或使用完整路径。"),
        (r"ResourceUnavailable|系统无法访问此文件|cannot execute the specified program", "系统未能启动程序，请检查可执行文件路径和访问权限。"),
        (r"PermissionError|AccessDenied|permission denied|access is denied|拒绝访问|权限不足","访问被拒绝，请检查路径和当前权限。"),
        (r"FileNotFoundError|PathNotFound|no such file|cannot find path|does not exist|找不到路径|找不到指定的文件","文件或路径不存在，请核对名称和工作目录。"),
        (r"ModuleNotFoundError|cannot find module","依赖模块未找到。"),
        (r"CommandNotFoundException|not recognized as|command not found|无法将.+识别为","当前命令或可执行程序不可用。"),
        (r"AssertionError|assertion failed|[1-9]\d* failed\b","测试断言失败，展开输出查看预期值与实际值。"),
        (r"SyntaxError|ParserError","命令或代码存在语法错误。"),
        (r"timed out|timeout expired","执行超时。"),
        (r"Action declined","操作未获批准。"),
    ]
    for pattern,reason in rules:
        if re.search(pattern,output,re.I):
            return reason
    if code is None and not output.strip():
        return '执行端未返回退出码和输出，无法确认命令是否已启动。'
    if code==1 and not re.sub(r'^\[exit_code=1\]|\(no output, exit_code=1\)','',output).strip():
        if re.fullmatch(r'\s*(?:rg|grep|findstr)(?:\.exe)?\s+[^|;&\n]+',cmd,re.I):
            return '这个搜索命令的退出码 1 通常表示未匹配到内容。'
        return '命令返回非零退出码，执行端没有提供错误输出，无法确认具体原因。'
    return '执行端未报告明确原因，请核对下方输出。'

def command_data(cmd,output,code=None,failed=False,ws=None):
    cmd=cmd if isinstance(cmd,str) else ''
    output=output if isinstance(output,str) else ''
    hide=_PRIVATE.search(cmd)
    files=[]
    for m in re.finditer(r'''(?ix)(?:\bGet-Content|\bcat|\btype|\bhead|\btail)\s+(?:(?:-LiteralPath|-Path|-Raw)\s+)*("[^"\r\n]+"|'[^'\r\n]+'|[^\s|;"']+)''',cmd):
        name=m.group(1).strip('"\'')
        if name and not name.startswith('-') and name not in files:
            files.append(safe(name,240))
    return dict(command=safe(cmd,1800),cwd=safe(str(ws),300) if ws else '',paths=files[:10],
                output='涉及敏感路径，已隐藏输出' if hide else safe(output),
                exit=code,reason=explain(code,output,cmd) if failed or code not in (0,None) else '')

def text_at(root,name):
    try:
        p=(root/name).resolve()
        if not p.is_relative_to(root) or _PRIVATE.search(str(p.relative_to(root))) or p.is_symlink():
            return None
        if not p.exists():
            return ''
        if not p.is_file() or p.stat().st_size>160000:
            return None
        with p.open('rb') as f:
            raw=f.read(160001)
        if len(raw)>160000 or b'\0' in raw:
            return None
        return raw.decode('utf-8-sig')
    except (OSError,UnicodeError,RuntimeError,ValueError,TypeError):
        return None

def patch(name,before,after):
    if before is None or after is None:
        return dict(path=safe(name,250),note='敏感路径、二进制、大文件或缺少变更前快照，无法生成文本差异。')
    if before==after:
        return dict(path=safe(name,250),note='未检测到文本变化')
    a,b=before.splitlines(keepends=True),after.splitlines(keepends=True)
    if len(a)+len(b)>9000:
        return dict(path=safe(name,250),note='行数过多，未生成逐行对比。')
    lines=list(difflib.unified_diff(a,b,fromfile='a/'+name,tofile='b/'+name,n=3))
    return dict(path=safe(name,250),diff=safe('\n'.join(x.rstrip('\r\n') for x in lines),6500),
                added=sum(x.startswith('+') for x in lines[2:]),removed=sum(x.startswith('-') for x in lines[2:]))

class Snapshots:
    def __init__(self,root):
        self.root=Path(root).resolve()
        self.cache={}
        self.complete=True
        self.size=0
        self.dirs=set()
        for folder,dirs,files in os.walk(self.root):
            if len(self.dirs)>=160 or len(self.cache)>=600 or self.size>4_000_000:
                self.complete=False
                break
            self.dirs.add(Path(folder))
            dirs[:]=[d for d in dirs if not d.startswith('.') and d not in ('dist','node_modules','venv','__pycache__','target','build') and not os.path.islink(os.path.join(folder,d)) and not getattr(os.path,'isjunction',lambda _:False)(os.path.join(folder,d))]
            for n in files:
                if n.startswith('.') or _PRIVATE.search(n):
                    continue
                if len(self.cache)>=600 or self.size>4_000_000:
                    self.complete=False
                    return
                p=Path(folder)/n
                content=text_at(self.root,p)
                self.cache[p]=content
                self.size+=len(content or '')
    def change(self,name,kind):
        try:
            p=(self.root/name).resolve()
            if not p.is_relative_to(self.root):
                return dict(path=safe(name,250),note='仅展示项目内的文本差异')
            old=self.cache.get(p,'' if kind=='add' else None)
            new=text_at(self.root,p)
            self.cache[p]=new
            return patch(str(p.relative_to(self.root)),old,new)
        except (OSError,RuntimeError,ValueError):
            return dict(path=safe(name,250),note='未取得文件快照')

# Keep public display fields only. Never serialize whole protocol frames.
_ARG_LABEL = {
    'path':'路径', 'filepath':'文件路径', 'absolutepath':'绝对路径', 'targetfile':'目标文件',
    'filename':'文件名', 'directory':'目录', 'directorypath':'目录', 'dirpath':'目录',
    'searchpath':'搜索范围', 'cwd':'工作目录', 'workingdirectory':'工作目录',
    'startline':'起始行', 'endline':'结束行', 'offset':'偏移', 'limit':'数量限制',
    'pattern':'匹配模式', 'query':'查询', 'glob':'文件模式', 'includes':'包含',
    'command':'命令', 'commandline':'命令', 'url':'地址',
    'recursive':'递归', 'explanation':'调用说明', 'description':'操作说明',
}
def _object(value):
    if isinstance(value,str) and value.lstrip().startswith(('{','[')):
        try:
            return json.loads(value)
        except (ValueError,RecursionError):
            return None
    return value

def public_result(value,depth=0):
    if depth>4:
        return ''
    value=_object(value)
    if isinstance(value,list):
        return safe('\n'.join(filter(None,(public_result(x,depth+1) for x in value[:16]))),8000)
    if isinstance(value,dict):
        if value.get('type') in ('reasoning','thinking','thought','image','binary'):
            return ''
        parts=[]
        for key in ('code','message','error','details','detail','reason','text','content','stdout','stderr','output','result'):
            if key in value:
                text=public_result(value[key],depth+1)
                if text:
                    parts.append(('错误码 '+text) if key=='code' else text)
        return safe('\n'.join(parts),8000)
    return safe(str(value),8000) if isinstance(value,(str,int,float)) else ''

def public_tool(name,info,step=None,prior=None):
    step=step or {}
    data=dict(prior or {})
    data['tool']=safe(name,90) or '工具'
    if type(step.get('step_index')) is int:
        data['index']=step['step_index']
    if type(step.get('duration_seconds')) in (int,float):
        data['seconds']=round(step['duration_seconds'],3)
    args=_object(info.get('parameters') or info.get('arguments') or info.get('args') or info.get('input'))
    fields=dict(data.get('fields',{}))
    if not isinstance(args,dict):
        args=info
    for k,v in args.items():
        label=_ARG_LABEL.get(str(k).lower().replace('_',''))
        if not label or not isinstance(v,(int,float,str)):
            continue
        if isinstance(v,str) and v.lstrip().startswith(('{','[')):
            continue
        fields[label]=safe(str(v),1200)
    if fields:
        data['fields']=fields
    if any(_PRIVATE.search(v) for v in fields.values()):
        data['output']='涉及敏感路径，已隐藏工具返回'
        data.pop('failure',None)
        return data
    error=public_result(info.get('error') or step.get('error') or info.get('error_message'))
    if error and not re.fullmatch(r'[\w-]+',error,flags=re.ASCII):
        data['failure']=error
    elif error in ('ENOENT','EPERM','EACCES','PERMISSION_DENIED','NOT_FOUND','UNAVAILABLE','DEADLINE_EXCEEDED'):
        data['failure']=error
    result=public_result(info.get('output') or info.get('result') or info.get('response') or step.get('output') or step.get('result'))
    if result:
        data['output']=result
    return data

def tool_detail(root,event,payload,cache):
    args=payload.get('args') or {}
    tool=payload['tool']
    done=event=='tool.result'
    name=args.get('path') or args.get('file_path') or args.get('directory') or ''
    name=name if isinstance(name,str) else ''
    cmd=args.get('command') or args.get('start_command') or ''
    if isinstance(args.get('commands'),list):
        cmd='\n'.join(str(c) for c in args['commands'])
    result=str(payload.get('result','')) if done else ''
    codes=[int(n) for n in re.findall(r'(?:^\[exit_code=|^\(no output, exit_code=|^\[(?:PASS|FAIL)\] \(exit=)(-?\d+)',result,re.M) if len(n)<15]
    code=next((n for n in codes if n),codes[0] if codes else None)
    if tool=='run_bash' and done and code is None and not payload.get('is_error') and not result.startswith('[error]'):
        code=0
    failed=bool(payload.get('is_error') or code or (tool=='quick_verify' and ('[FAIL]' in result or 'GATES_FAILED' in result)))
    if failed and code == 0:
        code=None
    details=command_data(cmd,result,code,failed,root) if cmd else {}
    if name:
        details['paths']=[safe(name,300)]
        if _PRIVATE.search(name):
            details['output']='涉及敏感路径，已隐藏输出'
    if tool=='grep_code':
        if args.get('pattern'):
            details['pattern']=safe(args['pattern'],300)
        files=list(dict.fromkeys(re.findall(r'^(.{1,300}?):\d+:',result,re.M)))
        if files:
            details['paths']=[safe(p,300) for p in files[:15]]
            if any(_PRIVATE.search(p) for p in files):
                details['output']='涉及敏感路径，已隐藏输出'
    if tool in ('write_file','edit_file') and name:
        key=(payload.get('agent'),payload.get('id'),name)
        if done:
            old=cache.pop(key,None)
            if not failed:
                details['changes']=[patch(name,old,text_at(root,name))]
        else:
            cache[key]=text_at(root,name)
    if done and (failed or tool in ('read_file','list_files','grep_code','quick_verify','write_file','edit_file')):
        details.setdefault('output',safe(result))
        if failed:
            details.setdefault('reason',explain(code,result,cmd))
    details['tool']=safe(tool,90)
    fields=public_tool(tool,{'parameters':args}).get('fields',{})
    if name:
        for label in ('路径','文件路径','目录'):
            fields.pop(label,None)
    if cmd:
        fields.pop('命令',None)
    if details.get('pattern'):
        fields.pop('匹配模式',None)
    if fields:
        details['fields']=fields
    if done and result and not details.get('output'):
        details['output']=public_result(result)
    return details,failed
