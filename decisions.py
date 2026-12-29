"""Session-bound questions for Harness Desktop. A reply is never shell permission."""
from __future__ import annotations

from collections import Counter
import json
import os
from pathlib import Path
import re
import threading
import time
import unicodedata
from uuid import uuid4

from checkpoint import RunPaused


def normalized(text):
    return unicodedata.normalize("NFKC", text).casefold().strip()


def choose(text, choices):
    """Only unambiguous, user-entered answers. Never called to accept a permission."""
    t = normalized(text).strip("。!！ .")
    match = re.fullmatch(r"(?:(?:我)?(?:选|选择|倾向|用|要|按|方案|选项|就用|采用)\s*)?(?:第\s*)?([abcd1234一二三四])(?:个|项|种|方案)?(?:吧|即可|就好)?", t)
    if match:
        idx = "abcd1234一二三四".index(match.group(1)) % 4
        return idx if idx < len(choices) else None
    hit = [i for i, s in enumerate(choices) if t == normalized(s["title"])]
    return hit[0] if len(hit) == 1 else None


def question_options(options):
    if not isinstance(options, list) or not 2 <= len(options) <= 4:
        raise ValueError("请给出 2 到 4 个有实际差异的方案")
    clean = []
    for option in options:
        if not isinstance(option, dict):
            raise ValueError("选项需包含标题和影响")
        name, detail = option.get("title"), option.get("detail")
        if not isinstance(name, str) or not isinstance(detail, str) or not (
            1 <= len(name.strip()) <= 64 and 2 <= len(detail.strip()) <= 240
        ) or re.search(r"[\x00-\x1f\u202a-\u202e\u2066-\u2069]", name+detail):
            raise ValueError("每个选项需要短标题和明确的效果说明")
        clean.append({"title": name.strip(), "detail": detail.strip()})
    if len({normalized(o["title"]) for o in clean}) < len(clean):
        raise ValueError("方案不能重复")
    return clean


def question_fields(question, options=None):
    if (not isinstance(question, str) or not 2 <= len(question.strip()) <= 240
            or re.search(r"[\x00-\x1f\u202a-\u202e\u2066-\u2069]", question)):
        raise ValueError("问题应简明具体")
    return question.strip(), [] if options is None or options == [] else question_options(options)


class ReplyQuestion:
    """Optional last-line request for text-only clients. Never interpret ordinary prose as a tool."""
    limit = 3

    def __init__(self, marker=None):
        self.marker = marker or "[[SG_ASK_" + uuid4().hex[:12] + "]]"
        self.instruction = (
            "\n仅当用户要求你提问或缺少影响结果的关键信息时，在操作前提问并结束本次回复，等用户回答。"
            "可先简短说明，最后单独一行严格按以下格式输出，不加代码围栏，替换示例文字：\n"
            + self.marker + ' {"question":"具体问题？","options":[{"title":"选项一","detail":"具体影响"},'
            '{"title":"选项二","detail":"具体影响"}]}\n'
            "一次一问，每次追问（含第二个问题）都必须使用同一格式，不要直接以普通问句结束。"
            "给出 2 到 4 个不同选项，开放问题省略 options。不要索取密钥、密码或执行授权。"
            "保留用户提供的完整名称、代号和日期，不自行缩写。"
            "回答仅用于补充信息，不改变权限。其余情况直接完成任务，不输出标记。"
        )
        self.pending = ""
        self.line_start = True
        self.hidden = False

    def visible(self, text):
        """Hold a potential marker across token boundaries, without delaying normal text."""
        if self.hidden:
            return ""
        text = self.pending + text
        self.pending = ""
        output = []
        for part in text.splitlines(keepends=True):
            if self.line_start:
                if part.startswith(self.marker):
                    self.hidden = True
                    break
                if self.marker.startswith(part):
                    self.pending = part
                    break
            output.append(part)
            self.line_start = part.endswith(("\r", "\n"))
        return "".join(output)

    def parse(self, text):
        intro, _, line = text.rstrip().rpartition("\n")
        if not line.startswith(self.marker) or len(line) > 6000 or self.marker in intro:
            return None
        try:
            obj = json.loads(line[len(self.marker):])
            if not isinstance(obj, dict) or obj.keys() - {"question", "options"}:
                return None
            title, options = question_fields(obj.get("question"), obj.get("options"))
            if any(set(o) != {"title", "detail"} for o in obj.get("options") or []):
                return None
            return intro.rstrip(), title, options
        except (ValueError, RecursionError):
            return None


def permission_options(reason):
    label = {
        "edit_file": "按预览替换文本", "write_file": "写入列出的文件",
        "run_bash": "只运行这条命令", "quick_verify": "运行一次验证",
        "delegate_task": "委派本次只读调查", "browser_test": "允许本次浏览器测试",
        "start_preview_server": "启动本次预览", "propose_memory_rule": "保存这条候选偏好",
        "在所选项目运行命令": "只运行这条命令",
    }.get(reason, "仅允许本次操作")
    alternative = ("不运行该命令，保留输入与结果记录，方便调整后重试。"
                   if reason == "在所选项目运行命令" else "不执行本次操作。建议工作流尝试只读替代方案。")
    return [
        {"title": label, "detail": "仅限上方项目和参数。后续操作仍需逐次确认。"},
        {"title": "跳过这一步", "detail": alternative},
        {"title": "停止当前任务", "detail": "拒绝本次操作并暂停后续步骤。已完成的操作不会被撤销。"},
    ]


class DecisionDesk:
    def _ask(self, kind, title, choices, command="", reason="", timeout=120.0):
        uid, gate = uuid4().hex, threading.Event()
        deadline = time.monotonic()+timeout
        entry = dict(id=uid, kind=kind, command=command, reason=reason, title=title, options=choices,
                     workspace=str(self.active_workspace), created_at=time.time(), timeout=timeout)
        with self._lock:
            if self._stop_event.is_set():
                raise RunPaused("已停止等待选择")
            if self._approvals:
                raise ValueError("另有一项决定尚未处理")
            self._approvals[uid] = {**entry, "approved": False, "event": gate, "deadline": deadline}
        try:
            self.emit("approval.requested", entry)
            signaled = gate.wait(timeout=max(0, deadline-time.monotonic()))
        finally:
            with self._lock:
                result = self._approvals.pop(uid)
        stopped = self._stop_event.is_set()
        # The decision must have been posted before expiry. A cancelled run never resumes.
        ready = signaled and not stopped and result.get("reply") is not None
        approved = ready and result["approved"] is True and kind == "permission"
        resolved = dict(id=uid, kind=kind, approved=approved, choice=result.get("choice") if ready else None,
                        stopped=stopped, timed_out=not signaled)
        if kind == "question" and ready:
            resolved["answer"] = result["reply"]
        self.emit("approval.resolved", resolved)
        if stopped:
            raise RunPaused("已停止任务，未执行等待中的操作")
        return approved, result.get("reply") if ready else None, result.get("choice") if ready else None

    def request_approval(self, command, reason, timeout=120.0):
        self.decision_note = ""
        ok, reply, choice = self._ask("permission", "允许下一步操作吗？",
                                    permission_options(reason), command, reason, timeout)
        if not ok:
            self.decision_note = reply or "本次确认已超时，不得执行或自动重试。"
        return ok

    def request_input(self, question, options=None, timeout=300.0):
        title, clean = question_fields(question, options)
        _, reply, choice = self._ask("question", title, clean, timeout=timeout)
        if reply is None:
            raise RunPaused("问题尚未回答，已暂停")
        return {"answer": reply, "choice": choice, "permission": False}

    def decide(self, uid, choice=None, reply="", kind=None):
        if not isinstance(uid, str) or not isinstance(reply, str) or len(reply) > 1500:
            return False
        reply = reply.strip()
        with self._lock:
            entry = self._approvals.get(uid)
            if (not entry or kind != entry["kind"] or entry["event"].is_set()
                    or self._stop_event.is_set() or time.monotonic() >= entry["deadline"]):
                return False
            if choice == "stop" or (kind == "permission" and choice == "C" and not reply):
                self._stop_event.set()
                entry["event"].set()
                return True
            if choice == "custom" and reply:
                i = choose(reply, entry["options"]) if kind == "question" else None
                if i is not None:
                    choice = "ABCD"[i]
                    reply = entry["options"][i]["title"]
            elif choice in tuple("ABCD"[:len(entry["options"])]) and not reply:
                item = entry["options"]["ABCD".index(choice)]
                reply = item["title"] + " · " + item["detail"]
            else:
                return False
            entry.update(choice=choice, reply=reply, approved=(kind == "permission" and choice == "A"))
            entry["event"].set()
            return True

    def resolve_approval(self, approval_id, approved):
        if not isinstance(approved, bool):
            return False
        return self.decide(approval_id, "A" if approved else "B", kind="permission")

    def project_search(self, query):
        import tools
        if not query or len(query) > 120:
            raise ValueError("用法 /search 关键词（不超过 120 个字符）")
        options = [
            {"title": "按内容查找", "detail": "匹配项目文本并列出对应行。"},
            {"title": "按文件名查找", "detail": "仅匹配文件或目录名称，不读取文件正文。"},
        ]
        response = self.request_input("要在哪里查找「"+query+"」？", options)
        choice, text = response["choice"], response["answer"]
        if choice == "B" or re.fullmatch(r"(?:搜|按|查找|查)?(?:文件名|目录名|名称)(?:找|搜索|查询)?",text):
            return tools.browse_workspace(query)
        if choice == "A" or re.fullmatch(r"(?:搜|按|查找|查)?(?:内容|全文|正文)(?:找|搜索|查询)?",text):
            return tools.grep_code(re.escape(query), ignore_case=True)
        search = re.fullmatch(r"(?:搜(?:索)?|查找|找|find)\s*[：:]?\s*(.{1,120})", text, re.I)
        if search:
            return tools.grep_code(re.escape(search.group(1)), ignore_case=True)
        return "没有执行操作。请选择内容、文件名或输入「查找 关键词」。"

    def project_review(self, query):
        import tools
        options = [
            {"title": "检查未提交的变更", "detail": "读取 Git 状态和差异，按文件核对本次工作。"},
            {"title": "查找待办标记", "detail": "在项目文本中搜索 TODO、FIXME 和 HACK，列出位置。"},
            {"title": "按文件类型统计", "detail": "列出主要语言、文件数和体积，跳过依赖目录与隐藏文件。"},
            {"title": "回顾最近文件", "detail": "按修改时间列出最近的 12 份项目文件，不读取正文。"},
        ]
        def intent(text):
            direct = choose(text, options)
            if direct is not None:
                return direct
            if re.search(r"不要|别|不想|取消|停止|执行|删除|修改|ignore|stop|don't|skip", text, re.I):
                return None
            flags = [bool(re.search(pattern, text, re.I)) for pattern in (
                r"变更|改动|diff|未提交|git 状态", r"待办|TODO|FIXME|HACK", r"文件类型|占用|大小统计|语言统计|文件统计", r"最近文件|最近更新|修改时间|最近动过")]
            return flags.index(True) if sum(flags) == 1 else None
        n = intent(query)
        if n is not None:
            self.emit("activity", dict(title="已按你的要求选择", detail=options[n]["title"], state="info"))
        else:
            result = self.request_input("这次要如何检查当前项目？", options)
            answer = result["answer"].strip()
            n = "ABCD".index(result["choice"]) if result["choice"] in ("A", "B", "C", "D") else intent(answer)
            if n is None:
                search = re.fullmatch(r"(?:搜(?:索)?|查找|找|find)\s*[：:]?\s*(.{1,160})", answer, re.I)
                if search:
                    return tools.grep_code(re.escape(search.group(1)), ignore_case=True)
                return "没有执行操作。可以输入「查找 关键词」或选择上面的具体检查方式。"
        if n == 0:
            return self.offline("/diff")
        if n == 1:
            return tools.grep_code(r"\b(TODO|FIXME|HACK)\b", ignore_case=True)
        return inventory(self.active_workspace, recent=n == 3)


def inventory(root, recent=False):
    """Bounded metadata only. Never follow a symlink, junction or hidden directory."""
    def safe(path):
        return not path.is_symlink() and not getattr(path, "is_junction", lambda: False)()
    counts, sizes, dates = Counter(), Counter(), []
    skip = {"node_modules", "dist", "build", "__pycache__", "venv", "target", "vendor"}
    seen, entries = 0, 0
    for current, dirs, files in os.walk(root, followlinks=False):
        folder = Path(current)
        dirs[:] = sorted(n for n in dirs if not n.startswith(".") and n.lower() not in skip and safe(folder / n))
        entries += len(dirs)
        for name in sorted(files):
            entries += 1
            f = folder / name
            if entries > 12000:
                break
            if name.startswith(".") or not safe(f) or not f.is_file():
                continue
            try:
                st = f.stat()
                size = st.st_size
                if recent:
                    dates.append((st.st_mtime, str(f.relative_to(root))))
            except OSError:
                continue
            ext = f.suffix.lower()[:24] or "无扩展名"
            counts[ext] += 1
            sizes[ext] += size
            seen += 1
        if entries > 12000:
            break
    if recent:
        return "\n".join(["最近更改的文件（本地时间）"+(" · 部分目录" if entries>12000 else "")] +
             [time.strftime("%Y-%m-%d %H:%M",time.localtime(ts))+" · "+p for ts,p in sorted(dates, reverse=True)[:12]])
    head = f"统计 {seen} 个文件，共 {sum(sizes.values()):,} 字节" + ("（仅前 12000 条目录项）" if entries > 12000 else "")
    return "\n".join([head] + [f"{s}  ·  {n} 项  ·  {sizes[s]:,} 字节" for s, n in counts.most_common(32)])


QUESTION_SCHEMA = {"type": "function", "function": {
    "name": "request_user_input",
    "description": "Ask a concrete question at a real decision point. Omit options for free text, or supply two to four distinct options with their effects. Never request secrets. Does not grant permissions or execute anything.",
    "parameters": {"type": "object", "additionalProperties": False, "required": ["question"],
        "properties": {"question": {"type": "string"}, "options": {"type": "array", "minItems": 2, "maxItems": 4, "items": {
            "type": "object", "additionalProperties": False, "required": ["title", "detail"],
            "properties": {"title": {"type": "string"}, "detail": {"type": "string"}}}}}}
}}
INVENTORY_SCHEMA = {"type": "function", "function": {
    "name": "project_inventory",
    "description": "Summarize file types, counts and total sizes for the current project, skipping hidden/build directories.",
    "parameters": {"type": "object", "additionalProperties": False, "properties": {}}
}}
