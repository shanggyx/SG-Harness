"""Project public execution events onto a bounded, display-only timeline."""
import json
import re
import threading
from queue import Empty, Queue
from client_failure import ClientTrace
from execution_details import public_tool, safe


def brief(value, size=420):
    if not isinstance(value, str):
        return ""
    value = re.sub(r"(?i)\b(?:sk-[\w-]{9,}|gh[pousr]_\w+|github_pat_\w+|Bearer\s+\S+)", "[已隐藏]", value)
    value = re.sub(r'(?i)(?:password|token|secret|api[_-]?key)\s*["\x27]?\s*[:=]\s*\S+', "[已隐藏]", value)
    value = re.sub(r"(?i)https?://\S+", "[链接]", value)
    return " ".join(value.split())[:size]


def command_kind(cmd):
    # Labels are inferred. The expandable detail carries the actual evidence.
    for pattern, label in (
        (r"\b(?:pytest|unittest|vitest|jest|test)\b", "运行测试"),
        (r"\b(?:get-content|cat|head|tail)\b", "读取文件"),
        (r"\b(?:rg|grep|select-string)\b", "搜索代码"),
        (r"\b(?:get-childitem|ls|dir)\b", "浏览目录"),
        (r"\bgit\s+(?:diff|status|log|show)\b", "查看 Git 状态"),
        (r"\b(?:build|compile|tsc)\b", "构建项目"),
    ):
        if re.search(pattern,cmd,re.I):
            return label
    return "运行命令"


class GeminiReply:
    """Only the final completed public response step may fill a missing result."""
    def __init__(self):
        self.reset()

    def reset(self):
        self.key = None
        self.text = ""
        self.done = False

    def update(self, step):
        if not isinstance(step, dict) or step.get("step_type") != "agent_response":
            self.reset()
            return
        key = (step.get("conversation_id"), step.get("step_index"))
        if key != self.key:
            self.key, self.text, self.done = key, "", False
        if self.done:
            return
        delta = step.get("text_delta")
        if isinstance(delta, str):
            self.text = (self.text + delta)[-60000:]
        self.done = step.get("state") == "DONE"

    def finish(self, result):
        if not isinstance(result, dict) or result.get("status") != "SUCCESS" or not self.done:
            return
        if self.key[0] != result.get("conversation_id") or str(result.get("response") or "").strip():
            return
        result["response"] = self.text


class ClientEvents:
    def __init__(self, provider, emit, workspace=None, snapshots=None):
        self.workspace,self.snapshots=workspace,snapshots
        self.commands={}
        self.tool_steps={}
        self.trace = ClientTrace(provider)
        if provider == "agy":
            self.reply = GeminiReply()
        self.provider, self.emit = provider, emit
        self.last = ""
        self.comment = ""
        self.count = 0

    def step(self, title, detail="", state="info", key="", evidence=None):
        self.count += 1
        if self.count <= 300:
            self.emit("activity", dict(title=title, detail=brief(detail), state=state, key=brief(key, 80), evidence=evidence))

    def accept(self, line):
        try:
            frame = json.loads(line)
        except (ValueError, UnicodeError, RecursionError):
            return
        if not isinstance(frame, dict):
            return
        # Some CLI versions report standalone tool results instead of step_update.
        # Feed refusals through the same stop and diagnostic path.
        if self.provider == "agy" and (frame.get("type") or frame.get("event")) == "tool_result":
            status = str(frame.get("state") or frame.get("status") or "").upper()
            if frame.get("error") or frame.get("error_message") or status in ("ERROR","FAILED","DENIED"):
                frame = {"event":"step_update","step_update":{
                    "step_type":"tool","step_index":frame.get("step_index"),
                    "tool_name":frame.get("tool_name") or frame.get("name"),
                    "state":"DENIED" if status == "DENIED" else "ERROR","tool_info":frame}}
        tool = self.trace.observe(frame)
        if tool:
            name, state = tool
            step = frame["step_update"]
            index = step.get("step_index")
            key = (index,name) if type(index) is int else None
            info = step.get("tool_info")
            info = info if isinstance(info,dict) else {}
            evidence = public_tool(name,info,step,self.tool_steps.get(key))
            if state in ("DONE", "ERROR", "FAILED", "DENIED"):
                self.tool_steps.pop(key,None)
                if state=="DENIED":
                    evidence.setdefault("failure","执行端拒绝了这次调用。")
                evidence["status"]=state
                ok = state=="DONE" and "failure" not in evidence
                if not ok:
                    evidence["problem"]=self.trace.tool_problem or "tool"
                label={"denied":"拒绝访问","missing_file":"文件不存在","permission":"权限不足"}.get(evidence.get("problem"),state)
                self.step("工具完成" if ok else "工具失败", name + " · " + label, "ok" if ok else "error",evidence=evidence)
            elif key and len(self.tool_steps)<48:
                self.tool_steps[key]=evidence
        event = frame.get("type") or frame.get("event")
        if self.provider == "agy":
            if event == "step_update":
                if tool and self.reply.text:
                    self.step("进度说明",self.reply.text,evidence={"speech":safe(self.reply.text,8000)})
                self.reply.update(frame.get("step_update"))
            elif event == "result":
                if isinstance(frame.get("result"), dict) and not self.trace.denied and not frame["result"].get("denied_actions"):
                    self.reply.finish(frame.get("result"))
                self.last = json.dumps(frame,ensure_ascii=False)
            elif event == "init":
                self.reply = GeminiReply()
                self.last = ""
                self.step("Gemini 已连接")
            elif event in ("tool_use","tool_result","tool_call"):
                self.reply = GeminiReply()
                name=brief(frame.get("tool_name") or frame.get("name"),80)
                evidence=public_tool(name,frame)
                self.step("工具返回" if event == "tool_result" else "调用工具",name,
                          "error" if frame.get("error") else "info",evidence=evidence)
            return
        if event == "turn.started":
            self.step("Codex 已接收任务")
        usage = frame.get("usage")
        if isinstance(usage,dict) and "input_tokens" in usage:
            self.emit("model.usage",dict(model=frame.get("model"),reportedModel=bool(frame.get("model")),
                input=usage.get("input_tokens"),output=usage.get("output_tokens"),
                cached=usage.get("cached_input_tokens"),reasoning=usage.get("reasoning_output_tokens")))
        item = frame.get("item")
        if not isinstance(item,dict) or event not in ("item.started","item.updated","item.completed"):
            return
        kind = item.get("type")
        end = event == "item.completed"
        key = item.get("id") or ""
        if kind == "agent_message":
            if not end or not isinstance(item.get("text"),str):
                return
            if self.last:
                self.step("进度说明",self.last,evidence={"speech":safe(self.last,8000)})
                self.last = ""
            if item.get("phase") == "commentary":
                self.comment = item["text"]
                self.step("进度说明",self.comment,evidence={"speech":safe(self.comment,8000)})
            else:
                self.last = item["text"]
            return
        if self.last:
            self.step("进度说明",self.last,evidence={"speech":safe(self.last,8000)})
            self.last = ""
        if kind == "reasoning":
            # Only an explicit public summary is accepted, never item.text.
            if end and isinstance(item.get("summary"),str) and item["summary"]:
                self.step("推理摘要",item["summary"])
            elif event != "item.updated":
                self.step("模型分析",state="ok" if end else "live",key=key)
            return
        failed = item.get("status") in ("failed","error","declined") or item.get("exit_code") not in (None,0)
        state = ("error" if failed else "ok") if end else "live"
        if kind == "command_execution":
            from execution_details import command_data
            code=item.get("exit_code")
            cmd=item.get("command") or self.commands.get(key,"")
            if not end:
                self.commands[key]=cmd
            else:
                self.commands.pop(key,None)
            output=item.get("aggregated_output") or "\n".join(v for v in (item.get("stdout"),item.get("stderr")) if isinstance(v,str)) or item.get("output") or ""
            error=item.get("error")
            if isinstance(error,dict):
                error=error.get("message")
            if not output and isinstance(error,str):
                output=error
            if end and code is None and not failed:
                state="unknown"
            evidence=command_data(cmd,output,code,failed,item.get("cwd") or self.workspace)
            if item.get('status')=='declined':
                evidence['reason']='执行端拒绝了该命令，没有成功执行记录。'
            summary=" · ".join(evidence["paths"][:2]+([f"退出码 {code}"] if isinstance(code,int) else []))
            self.step(command_kind(str(cmd)),summary,state,key,evidence)
        elif kind == "file_change":
            files,changes=[],[]
            for change in (item.get("changes") or [])[:8]:
                if not isinstance(change,dict) or not isinstance(change.get("path"),str):
                    continue
                name,action=change["path"],change.get("kind")
                files.append({"add":"新增","update":"修改","delete":"删除"}.get(action,"变更")+" "+brief(name,110))
                if not end:
                    continue
                if self.snapshots and not failed:
                    changes.append(self.snapshots.change(name,action))
                else:
                    changes.append(dict(path=safe(name,250),note="没有可用的写入前快照。"))
            self.step("文件变更"," · ".join(files),state,key,dict(changes=changes,paths=files))
        elif kind == "todo_list":
            tasks=[r for r in (item.get("items") or []) if isinstance(r,dict)]
            done=sum(bool(r.get("completed")) for r in tasks)
            self.step(f"计划 {done}/{len(tasks)}"," · ".join(brief(r.get("text"),80) for r in tasks if not r.get("completed")),state,key)
        elif kind in ("web_search","mcp_tool_call","collab_tool_call","image_view","dynamic_tool_call"):
            title={"web_search":"搜索网页","collab_tool_call":"协作委派","image_view":"查看图片"}.get(kind,"调用工具")
            name=brief(item.get("tool") or item.get("name") or kind,80)
            call_key=key if isinstance(key,str) and key else None
            evidence=public_tool(name,item,prior=self.tool_steps.get(call_key))
            if end:
                self.tool_steps.pop(call_key,None)
            elif call_key and len(self.tool_steps)<48:
                self.tool_steps[call_key]=evidence
            self.step(title,name,state,key,evidence)


class LiveOutput:
    """Drain stdout independently while leaving cancellation on the process owner."""
    def __init__(self, stream, events):
        self.events = events
        self.lines = Queue(maxsize=128)
        self.closed = threading.Event()
        self.worker = threading.Thread(target=self.read, args=(stream,),daemon=True)
        self.worker.start()

    def read(self, stream):
        from queue import Full
        try:
            with stream:
                while not self.closed.is_set():
                    line = stream.readline(4_000_001)
                    if not line:
                        break
                    if len(line) > 4_000_000:
                        while line and not line.endswith(b"\n"):
                            line = stream.readline(65536)
                        continue
                    while not self.closed.is_set():
                        try:
                            self.lines.put(line,timeout=.1)
                            break
                        except Full:
                            pass
        finally:
            self.closed.set()

    def pump(self, final=False):
        for _ in range(100000 if final else 64):
            try:
                line = self.lines.get(timeout=.05 if final else 0)
            except Empty:
                if final and not self.closed.is_set() and self.worker.is_alive():
                    self.worker.join(.15)
                    if self.worker.is_alive():
                        self.closed.set()
                    continue
                return
            self.events.accept(line)
