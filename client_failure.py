"""Allow-listed execution diagnostics. Never persist stderr, raw events or tool arguments."""
import re

REASONS = {
    "eligibility": ("客户端资格检查未通过", "请检查客户端的连接和账号资格，当前信息无法确认是否已退出登录。"),
    "loop": ("同一只读工具反复失败，已停止", "请先确认项目范围或直接附上相关文件。"),
    "config": ("客户端参数或配置无效", "请检查客户端版本和配置文件。"),
    "denied": ("工具访问被拒绝", "已停止本轮，未自动重试。可依据已取得的结果继续判断，或提供脱敏后的相关信息。"),
    "missing_file": ("工具找不到指定文件", "请核对工具使用的完整路径。一个位置不存在，不能说明整台电脑都没有该文件。"),
    "permission": ("访问被拒绝", "检查账号访问范围和项目权限，确认目标在当前工作区内。"),
    "login": ("登录验证失败", "请在对应客户端重新登录，或核对 API 密钥。"),
    "quota": ("可用额度不足", "请查看账号额度或切换账号。"),
    "limit": ("请求过于频繁", "等待限流解除后再试。"),
    "model": ("模型不可用", "请检查模型 ID 和账号可用模型。"),
    "context": ("输入超出模型上下文", "请压缩对话或缩小附件范围。"),
    "network": ("网络连接失败或中断", "请检查网络、代理和服务连接后重试。"),
    "timeout": ("请求超时", "请检查服务响应和网络状况，重试前核对已执行的操作。"),
    "service": ("上游服务暂时不可用", "请稍后重试或切换模型。"),
    "tool": ("工具执行失败", "请核对目标文件、工作区和工具可用性。"),
    "empty": ("没有返回可显示的正文", "请重新生成或切换模型。"),
    "incomplete": ("未收到完整的结束事件", "请核对客户端版本和连接状态，重试前检查任务进度。"),
    "stopped": ("任务已停止", "请核对停止前已完成的操作。"),
    "stdin": ("客户端未收到任务正文", "请检查 CLI 启动脚本和标准输入。优先使用原生程序，确认后重新发送。"),
    "startup": ("客户端在返回首个事件前退出", "还没有收到执行记录，无法确认具体原因。请检查客户端能否在当前目录启动，再重试或切换模型。"),
    "trust": ("客户端要求确认工作区信任", "请在 Codex 中核对项目位置和信任状态，再重新运行。"),
    "sandbox": ("客户端未能初始化沙箱", "请检查 Windows 沙箱设置和当前目录的访问权限，修复后重试。"),
    "storage": ("本机存储空间不足", "请检查系统临时目录和工作区所在磁盘的可用空间。"),
    "not_installed": ("未找到客户端程序", "请检查安装路径后重试。本次没有启动客户端。"),
    "launch": ("无法启动客户端", "检查客户端安装路径、工作目录和执行权限。"),
    "request": ("服务拒绝了请求", "请检查模型、请求参数和附件格式。"),
    "unknown": ("客户端未提供可识别的失败原因", "请检查客户端日志。仅凭退出码无法判断网络、登录或权限问题。"),
}
STATUS = {401:"login", 403:"permission", 408:"timeout", 429:"limit", 504:"timeout"}
# Only publish known tokens, never a matched line (may include headers or prompts).
SIGNALS = [
    ("stdin", r"no prompt provided via stdin|failed to read (?:prompt from |from )?stdin|empty prompt (?:on|from) stdin"),
    ("config", r"model provider .{1,100} not found"),
    ("trust", r"not inside a trusted directory|project is (?:not trusted|untrusted)|untrusted (?:project|workspace)"),
    ("sandbox", r"sandbox (?:setup|initialization) failed|failed to (?:start|initialize|set up) (?:windows )?sandbox"),
    ("storage", r"no space left on device|disk (?:is )?full|磁盘空间不足|os error 112\b"),
    ("config", r"failed to (?:parse|read|load) (?:user )?config|toml parse error|invalid value .{0,100}for .?--|unknown variant"),
    ("launch", r"cannot find the (?:file|path) specified|no such file or directory|系统找不到指定的(?:文件|路径)|os error [23]\b"),
    ("permission", r"拒绝访问|os error 5\b"),
    ("network", r"failed to connect|connection dropped|proxy connect|os error 100(?:54|61)\b|连接被重置|远程主机强迫关闭"),
    ("timeout", r"连接超时|os error 10060\b"),
    ("quota", r"insufficient_quota|quota exceeded|usage limit|credit balance|quota exhausted"),
    ("model", r"model_not_found|unsupported_model|model.{0,65}(?:not supported|does not exist|not found)"),
    ("context", r"context_length_exceeded|context window exceeded|context_window_exceeded"),
    ("login", r"unauthenticated|unauthorized|invalid_api_key|not logged in|token.{0,16}expired|please log in"),
    ("limit", r"rate.limit|too many requests|resource_exhausted"),
    ("permission", r"permission.denied|access.denied|forbidden|operation not permitted|sandbox.denied"),
    ("timeout", r"timed? ?out|deadline.exceeded|etimedout"),
    ("network", r"connection (?:reset|refused|aborted|closed)|stream disconnected|network (?:error|unreachable)|dns error|failed to lookup|econnreset|econnrefused|enotfound|unexpected eof|error sending request|apiconnectionerror"),
    ("config", r"unexpected argument|unknown flag|unrecognized option|error loading config|invalid configuration"),
    ("service", r"service unavailable|bad gateway|server_error|internal server error|overloaded"),
]
TOOLS = {"run_command", "view_file", "list_dir", "grep_search", "find_by_name", "read_file",
         "search_web", "read_url_content", "write_to_file", "replace_file_content"}
CLIENTS = {"agy":"Gemini", "codex":"Codex", "cursor":"Cursor", "t3":"T3"}


def classify(value):
    if isinstance(value, dict):
        value = " ".join(str(value.get(k, ""))[:2048] for k in
                         ("status", "code", "type", "status_code", "message", "error"))
    text = str(value or "")[-12000:].lower()
    status = re.search(r"(?:http(?:/\d(?:\.\d)?)?|status(?: code)?|code)[: =]+([45]\d\d)\b|^\s*([45]\d\d)\b", text)
    http = int(status[1] or status[2]) if status else None
    for kind, pattern in SIGNALS:
        if re.search(pattern, text):
            return kind, http
    if not http and "eligibility check failed" in text:
        return "eligibility", None
    return STATUS.get(http, "service" if http and http >= 500 else "request" if http else ""), http


class ExecutionFailure(RuntimeError):
    def __init__(self, kind, provider, phase, facts, retry=False):
        title, hint = REASONS[kind]
        self.retry = retry
        self.diagnostic = dict(code=kind, title=title, phase=phase, hint=hint, facts=dict(facts))
        self.client = CLIENTS.get(provider, "模型服务" if provider == "api" else "客户端")
        super().__init__(f"{self.client} · {title}。{hint}")


def tool_problem(state, error):
    """Interpret tool errors separately from process startup failures."""
    text = str(error or "")[:4096]
    if state == "DENIED" or re.search(r"user denied permission|permission check failed|permission_denied|用户拒绝", text, re.I):
        return "denied"
    if re.search(r"file does not exist|no such file|not_found|\bENOENT\b|找不到指定的文件|文件不存在", text, re.I):
        return "missing_file"
    if re.search(r"access denied|permission denied|EACCES|EPERM|拒绝访问", text, re.I):
        return "permission"
    return ""


class ClientTrace:
    def __init__(self, provider):
        self.provider = provider
        self.work = self.failed = False
        self.phase = "连接客户端"
        self.facts = {"最后事件":"未收到结构化事件"}
        self.tool_errors = 0
        self.last_index = None
        self.denied = False
        self.tool_seen = set()
        self.tool_problem = ""
        self.kind = ""

    def signal(self, value, source):
        kind, status = classify(value)
        if kind or not self.kind:
            self.kind = kind
            self.facts["错误来源"] = source
            if status:
                self.facts["HTTP"] = status

    def observe(self, frame):
        event = frame.get("type") or frame.get("event")
        if event in ("init","step_update","result","thread.started","turn.started","item.started",
                     "item.completed","turn.failed","error","response.failed","turn.completed"):
            self.facts["最后事件"] = event
        if event in ("error", "turn.failed", "response.failed"):
            self.failed = event != "error" or self.failed
            self.signal(frame.get("error") or frame, event)
        if frame.get("usage"):
            self.work = True
        if event in ("item.started", "item.completed", "item.updated", "tool_use", "tool_result", "tool_call"):
            self.work = True
            self.phase = "执行任务"
        if event in ("init", "turn.started"):
            self.phase = "等待模型回复"
        if event == "turn.completed":
            self.work = True
            self.phase = "读取回复"
            self.kind = ""
            self.facts = {"最后事件":event}
        if event != "step_update":
            return
        step = frame.get("step_update")
        if not isinstance(step, dict) or step.get("step_type") == "user_input":
            return
        self.work = True
        if step.get("step_type") == "agent_response":
            self.phase = "生成回复"
        if step.get("step_type") == "tool":
            self.phase = "调用工具"
            name = step.get("tool_name")
            tool = name if isinstance(name, str) and name in TOOLS else "其他工具"
            state = step.get("state")
            index = step.get("step_index")
            if state not in ("DONE", "ERROR", "FAILED", "DENIED"):
                return tool, state
            info = step.get("tool_info")
            info = info if isinstance(info, dict) else {}
            error = info.get("error") or info.get("error_message") or step.get("error")
            problem = tool_problem(state, error)
            # A terminal update can be enriched with a refusal after a generic ERROR.
            key = (index, tool, state, problem)
            if type(index) is int:
                if key in self.tool_seen:
                    return
                if len(self.tool_seen) < 2048:
                    self.tool_seen.add(key)
            self.tool_problem = problem
            if state == "DONE" and not error:
                self.tool_errors = 0
                self.facts.pop("连续失败次数", None)
                self.facts["工具成功"] = self.facts.get("工具成功", 0) + 1
            else:
                if self.facts.get("失败工具") != tool:
                    self.tool_errors = 0
                if type(index) is int and index != self.last_index and tool != "其他工具":
                    self.tool_errors += 1
                    self.last_index = index
                    self.facts["连续失败次数"] = self.tool_errors
                self.facts["失败工具"] = tool
                if type(index) is int:
                    self.facts["step_index"] = index
                label = {"denied":"工具拒绝访问", "permission":"权限不足", "missing_file":"文件不存在"}.get(self.tool_problem,"其他工具错误")
                self.facts[label] = self.facts.get(label, 0) + 1
                if self.tool_problem == "denied":
                    self.denied = True
                    self.facts.setdefault("首个拒绝工具", tool)
                    if type(index) is int:
                        self.facts.setdefault("首个拒绝步骤", index)
                self.signal(error, "step_update.tool_info.error")
                self.kind = self.tool_problem or self.kind or "tool"
            return tool, state

    def result(self, final):
        status = final.get("status")
        self.facts["result.status"] = status if status in ("SUCCESS","ERROR","FAILED","CANCELLED") else "其他或缺失"
        reply = final.get("response")
        self.facts["result.response"] = ("缺失" if "response" not in final else
            "有正文" if isinstance(reply, str) and reply.strip() else "空或格式异常")
        usage = final.get("usage")
        if isinstance(usage, dict):
            for k in ("input_tokens","output_tokens","thinking_tokens"):
                if type(usage.get(k)) is int:
                    self.work |= usage[k] > 0
                    self.facts[k] = usage[k]
        self.facts["最后事件"] = "result"
        if final.get("error"):
            self.signal(final["error"], "result.error")
        denied = final.get("denied_actions")
        if denied:
            self.denied = True
            self.kind = "denied"
            self.phase = "调用工具"
            self.facts["denied_actions"] = len(denied) if isinstance(denied, list) else "有拒绝记录"
            self.facts["错误来源"] = "result.denied_actions"

    def failure(self, fallback, stderr="", forced=False):
        if not self.kind and stderr and not forced:
            self.signal(stderr, "stderr")
        kind = fallback if forced else self.kind or fallback
        if self.denied and not forced:
            kind = "denied"
            self.phase = "调用工具"
            self.facts["自动重试"] = "禁止重试或改用其他工具访问"
            if self.facts.get("result.status") == "SUCCESS" and self.facts.get("result.response") != "有正文":
                self.facts["结果判定"] = "客户端正常结束，但未提供可显示的答案"
        if self.provider == "codex" and not forced and not self.work and self.facts["最后事件"] == "未收到结构化事件":
            self.phase = "客户端初始化（首个事件前）"
            self.facts["启动信息"] = "收到标准错误输出" if stderr.strip() else "无标准错误输出"
            code = re.search(r"(?:os error |winerror )(\d{1,5})\b", stderr, re.I)
            if code:
                self.facts["系统错误码"] = int(code[1])
            # Persist only public diagnostic phrases, never a free-form line of stderr.
            for phrase in ("No prompt provided via stdin", "failed to read stdin", "unexpected argument",
                           "TOML parse error", "not inside a trusted directory", "Windows sandbox setup failed",
                           "stream disconnected", "connection refused", "not logged in", "no space left on device"):
                if phrase.lower() in stderr.lower():
                    self.facts["客户端错误摘要"] = phrase
                    break
            if kind == "stdin":
                self.phase = "传递任务（首个事件前）"
            if kind == "unknown":
                kind = "startup"
        if forced:
            self.facts["错误来源"] = "本机执行控制"
        if kind in ("empty","incomplete"):
            self.phase = "读取回复"
        return ExecutionFailure(kind, self.provider, self.phase, self.facts,
                                retry=not self.work and kind in ("network","timeout","service") and not forced)


def api_failure(exc):
    status = getattr(exc, "status_code", None)
    name = type(exc).__name__
    if isinstance(status, int) and 400 <= status <= 599:
        kind, _ = classify(str(status)+" "+str(getattr(exc, "code", "") or ""))
        return ExecutionFailure(kind, "api", "请求模型", {"HTTP":status})
    kind = {"IncompleteStream":"incomplete","ContextLengthError":"context",
            "APIConnectionError":"network","APITimeoutError":"timeout","TimeoutError":"timeout"}.get(name)
    if kind:
        return ExecutionFailure(kind, "api", "请求模型", {"错误来源":name})
