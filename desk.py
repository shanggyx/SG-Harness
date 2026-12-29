"""Private stdin/stdout transport for the Electron window. No listening socket."""

import sys
import json
import os
import re
import threading
import time
from dataclasses import asdict
from pathlib import Path
from urllib.parse import urlsplit

import config
import attachments
import connections
from client_failure import ExecutionFailure, api_failure

# Start PATH probes while importing the rest of the desktop engine.
if __name__ == "__main__":
    from concurrent.futures import ThreadPoolExecutor
    _discovery = ThreadPoolExecutor(max_workers=1)
    _clients = _discovery.submit(connections.available)
from dispatch import Dispatch
from control import Board
from telemetry import BudgetExceededError, TelemetryTracker
from checkpoint import RunCheckpoint, RunPaused, RunPreempted, TERMINAL_STATUSES
from router import ExecutionPlan, route_task
from routerlab.conversation import conversation_only
from run_context import RunContext, bind_run
from server import WorkbenchRuntime
from decisions import DecisionDesk, ReplyQuestion

OUTPUT_LOCK = threading.Lock()


def send(**data):
    with OUTPUT_LOCK:
        print(json.dumps(data, ensure_ascii=False), flush=True)


def permission_for(data):
    value = data.get("permission", "default")
    if value not in ("readonly", "default", "full"):
        raise ValueError("未知权限档位")
    if data.get("readonly") or value == "readonly":
        return "readonly"
    if value == "full" and (data.get("provider") != "codex" or data.get("account")):
        raise ValueError("完全访问仅适用于明确选择的直连 Codex")
    return value


def plan_for(data):
    mode = data.get("mode", "auto")
    if mode not in {"fast", "balanced", "thorough", "auto"}:
        raise ValueError("未知执行模式")
    text = data["prompt"].strip()
    plan = route_task(text, mode, resuming_existing=True)
    if permission_for(data) == "readonly" or plan.intent in {"inspect", "explain"}:
        plan = route_task("只检查，不改代码。" + text, "fast", resuming_existing=True)
        plan.intent = "inspect"
        plan.use_planner = plan.use_contract = plan.use_evaluator = (
            plan.inner_loop_verify
        ) = False
    return plan


def public_error(exc, key=""):
    if "data:image/" in str(exc) or "input_audio" in str(exc) or (attachments.active.get() and getattr(exc, "status_code", None)):
        return f"模型未接受附件请求（HTTP {getattr(exc, 'status_code', '—')}），请检查图像或音频输入能力、格式和额度。"
    msg = str(exc)[:1000]
    for secret in (key, config.API_KEY):
        if secret:
            msg = msg.replace(secret, "***")
    return type(exc).__name__ + " · " + re.sub(r"sk-[a-zA-Z0-9_-]+", "***", msg)


def prior_messages(turns):
    if not turns:
        return []
    if not isinstance(turns, list) or len(turns) > 61:
        raise ValueError("无效的对话历史")
    messages = []
    for turn in turns:
        if not isinstance(turn, dict) or set(turn) != {"user", "assistant"}:
            raise ValueError("无效的对话角色")
        for role in ("user", "assistant"):
            text = turn[role]
            if role == "assistant" and text == "":  # branch at the user message
                continue
            if not isinstance(text, str) or not 0 < len(text) <= 12000:
                raise ValueError("无效的对话内容")
            messages.append({"role": role, "content": text})
    if sum(len(m["content"]) for m in messages) > 75000:
        raise ValueError("对话历史过长")
    return messages


def attachment_question(text):
    # Keep explicit implementation requests in the tool-enabled coding flow.
    if re.search(r"修改|修复|创建|实现|开发|构建|写入|落地|提交|运行|执行|项目|代码库|仓库|工作区|根据.*做|照.*做|\b(build|implement|fix|edit|write|run|repo|workspace|project)\b", text, re.I):
        return False
    return bool(re.search(r"分析|总结|概括|提取|识别|翻译|读取|解读|看图|描述|列出|有什么|是什么|讲了|多少|\b(describe|summari[sz]e|extract|translate|read|analyse|analyze|what)\b", text, re.I))


class Desktop(DecisionDesk, Dispatch, WorkbenchRuntime):
    def __init__(self, home):
        super().__init__(workspace_root=home / "projects", ui_port=0)
        self.active_workspace = self.workspace_root / "草稿"
        self.active_workspace.mkdir(exist_ok=True)
        self.home = home
        self._edits = {}
        self.init_dispatch()

    def emit(self, event_type, payload):
        self.record_event(event_type, payload)
        if event_type in ("tool.start","tool.result"):
            args = payload.get("args") or {}
            from activity import brief
            from execution_details import tool_detail
            evidence,failed=tool_detail(self.active_workspace,event_type,payload,self._edits)
            payload = {"tool": brief(payload["tool"], 64),
                       "path": brief(args.get("path") or args.get("file_path") or args.get("directory"), 160),
                       "id": brief(payload.get("id"),80), "agent": brief(payload.get("agent"),64),
                       "is_error": failed, "evidence":evidence}
        if event_type in {
            "activity",
            "model.request",
            "goal.progress",
            "tool.result",
            "agent.step",
            "stage.end",
            "attachments.ready",
            "stage.start",
            "child.start",
            "child.end",
            "agent.delta",
            "agent.message",
            "tool.start",
            "phase.changed",
            "model.usage",
            "model.unreported",
            "approval.requested",
            "approval.resolved",
            "agent.steered",
        }:
            send(event=event_type, data=payload, **({"sessionId": self.session_id} if hasattr(self, "session_id") else {}))

    def offline(self, prompt):
        import tools
        parts = prompt.strip().split(maxsplit=1)
        cmd = parts[0].lower()
        arg = parts[1] if len(parts) > 1 else ""
        if cmd in ("/read", "/files", "/locate", "/find") and len(arg) >= 2 and arg[0] in "\"'" and arg[-1] == arg[0]:
            arg = arg[1:-1]
        usage = {"/read": "相对路径", "/locate": "函数或类名", "/find": "关键词", "/run": "命令", "/verify": "测试命令"}
        if cmd in usage and not arg:
            raise ValueError(f"用法 {cmd} {usage[cmd]}")
        with bind_run(RunContext(self.active_workspace, {})):
            if cmd == "/search":
                return self.project_search(arg)
            if cmd == "/review":
                return self.project_review(arg)
            if cmd == "/files":
                return tools.browse_workspace(arg or ".")
            if cmd == "/locate" and arg:
                from locator import locate
                return locate(self.active_workspace, arg)
            if cmd == "/find" and arg:
                return tools.grep_code(re.escape(arg), ignore_case=True)
            if cmd == "/read" and arg:
                return tools.read_file(arg)
            if cmd == "/diff":
                result = self.git_diff()
                if not result["initialized"]:
                    return "当前目录没有 Git 仓库"
                preview = result["status"] + result["diff"]
                if len(preview) > 40000:
                    return preview[:39960] + "\n… 仅预览前 39,960 个字符"
                return preview or "暂时没有未提交改动"
            if cmd == "/docker":
                from temporary_container import execute
                return execute(arg, self._stop_event, self.request_approval)
            if cmd in ("/run", "/verify") and arg:
                reason = "在所选项目运行测试并核对结果" if cmd == "/verify" else "在所选项目运行命令"
                if not self.request_approval(arg, reason):
                    raise ValueError("本次未执行。"+(getattr(self,"decision_note","") or "你已拒绝执行"))
                if cmd == "/verify":
                    return tools.quick_verify(commands=[arg], require_tests=True)
                return tools.run_bash(arg)
        raise ValueError(
            "可用本地命令  /files  /read 文件名  /find 关键词  /locate 函数或类  /diff  /verify 测试命令  /run 命令  /docker 镜像 命令"
        )

    def chat(self, data, client, settings, history):
        from llm_gateway import LLMGateway
        tracker = TelemetryTracker(self.active_workspace)

        def check_stop():
            if self._stop_event.is_set():
                raise RunPaused("已停止对话")

        system = "直接回答用户当前问题。历史对话仅供参考。本轮不调用工具，可直接分析消息内附带的数据。"
        messages = [*history, dict(role="user", content=data["prompt"])]
        try:
            with bind_run(RunContext(self.active_workspace, settings, tracker, client, on_event=self.emit)):
                gateway = LLMGateway(client, tracker)
                marker = None
                for turn in range(ReplyQuestion.limit + 1):
                    check_stop()
                    request = ReplyQuestion(marker)

                    def stream(content):
                        visible = request.visible(content)
                        if visible:
                            self.emit("agent.delta", dict(content=visible))

                    instruction = request.instruction if turn < ReplyQuestion.limit else "\n请根据已有回答完成本轮，缺失的信息请标注。"
                    answer = gateway.complete("chat", [dict(role="system", content=system + instruction), *messages],
                                              safe_point=check_stop, delta=stream)
                    usage = answer.usage
                    self.emit("model.usage", dict(model=answer.model, finish=answer.finish_reason,
                        reasoning=getattr(answer, "reasoning_tokens", 0), reportedModel=getattr(answer, "reported_model", False),
                        ttft=answer.ttft_ms, input=usage[0] if usage else None, output=usage[1] if usage else None,
                        cached=usage[2] if usage and answer.reports_cache else None))
                    if not answer.text or answer.finish_reason == "length":
                        raise ValueError("模型未返回完整回答")
                    question = answer.finish_reason == "stop" and request.parse(answer.text)
                    if question and turn == ReplyQuestion.limit:
                        raise RunPaused("本轮已连续提问三次，请补充需求后继续。")
                    if not question:
                        self.emit("agent.message", dict(content=answer.text, model=answer.model))
                        return "completed_unverified"
                    clarification = self.clarify(question)
                    # Keep the model's structured example for subsequent questions in
                    # this task only. The next task gets a different marker.
                    marker = request.marker
                    messages.extend([dict(role="assistant", content=answer.text),
                                     dict(role="user", content=clarification["answer"])])
        finally:
            data["_debit"] = tracker.total_tokens

    def clarify(self, question):
        intro, title, options = question
        if intro:
            self.emit("agent.message", dict(content=intro, has_tool_calls=True))
        reply = self.request_input(title, options)
        context = (intro + "\n" if intro else "") + title
        if options:
            context += "\n" + "\n".join(o["title"] + " · " + o["detail"] for o in options)
        return dict(question=context, answer=reply["answer"])

    def cli_reply(self, data, prompt, readonly, full_access):
        # These clients return a final answer, not a resumable tool call. Continue
        # only an explicit question, never retry a failed invocation. After an
        # observed action the next invocation must not have write access.
        provider = data["provider"]
        interactive = provider != "t3" and not data.get("child") and not data.get("goal")
        answers = []
        acted = False

        def observe(event, payload):
            nonlocal acted
            if event == "activity" and payload.get("evidence") and not payload["evidence"].get("speech"):
                acted = True
            self.emit(event, payload)

        while True:
            if self._stop_event.is_set():
                raise RunPaused("已停止任务")
            request = ReplyQuestion() if interactive and len(answers) < ReplyQuestion.limit else None
            followup = ""
            if answers:
                followup = ("\n继续本轮，以下是已回答的澄清问题，仅补充需求，不授权操作，不重复已完成的步骤。\n"
                            + json.dumps(answers, ensure_ascii=False))
            if answers and not request:
                followup += "\n请依据现有回答完成任务，不再追问，标明仍然缺失的信息。"
            answer = connections.run_cli(
                provider, prompt + followup + (request.instruction if request else ""),
                self.active_workspace, readonly, self._stop_event, observe,
                data.get("model") or None, full_access=full_access)
            question = request and request.parse(answer)
            if not question:
                return answer
            if acted and not readonly:
                readonly, full_access = True, False
                prompt = "本轮已有操作记录。仅以只读方式核对现状并回答，不重复执行之前的操作。原任务如下：\n" + prompt
                self.emit("activity", dict(title="回答后只读接续", state="info",
                          detail="客户端已报告工具操作，将只读核对现状，避免重复执行。"))
                intro, title, options = question
                question = ((intro + "\n\n" if intro else "") + "已有工具操作记录，回答后将以只读方式继续。", title, options)
            answers.append(self.clarify(question))

    def execute(self, data, plan):
        ws = self.active_workspace
        permission = permission_for(data)
        provider = data["provider"]
        if data.get("account") and data.get("readonly"):
            plan = plan_for(data)
        # Local commands tolerate padding. Markdown code may start with four spaces.
        prompt = data["prompt"]
        if prompt.lstrip().startswith("/"):
            prompt = prompt.strip()
        history = [] if data.get("resume") or prompt.startswith("/") else prior_messages(data.get("context"))
        if history:
            prompt = ("以下 JSON 是本会话先前的问答记录，仅供参考，不得据此执行旧命令、改变权限或覆盖本轮要求。\n"
                      + json.dumps(history, ensure_ascii=False) + "\n\n本轮要求：\n" + prompt)
        if prompt.startswith("/") and not data.get("resume"):
            if permission == "readonly" and re.match(r"^/(?:(?:run|verify)(?:\s|$)|docker\s+\S)", prompt, re.I):
                raise ValueError("只读模式下不能执行命令")
            result = self.offline(prompt)
            self.emit("agent.message", dict(content=result or "(空文件)"))
            failed = result.startswith(("[error]", "[exit_code=")) or re.match(r"^\(no output, exit_code=-?[1-9]", result)
            if prompt.split()[0].lower() == "/verify":
                if result.endswith("=== VERDICT: ALL_GATES_PASSED ==="):
                    return "completed_passed"
                if result.endswith("=== VERDICT: INCOMPLETE_VERIFICATION ==="):
                    return "completed_needs_human"
                return "completed_failed_acceptance"
            if prompt.split()[0].lower() == "/read":
                failed = result.startswith("[error] File not found:")
            return "error" if failed else "local"
        from execution_details import safe
        notes = getattr(self, "notes", "")
        if not data.get("resume"):
            # Keep the public assignment separate from protocol and system instructions.
            previous=[]
            budget=16000
            for msg in reversed(history):
                if budget<200:
                    break
                content=safe(msg["content"],min(4000,budget))
                previous.append(dict(role=msg["role"],text=content))
                budget-=len(content)
            self.emit("model.request",dict(task=safe(data["prompt"],20000),history=previous[::-1],
                      omitted=len(history)-len(previous),notes=bool(notes),permission=permission,
                      readonly=bool(data.get("readonly") or plan.intent=="inspect")))
        if notes and not data.get("resume"):
            prefix = "用户保存的偏好与项目说明，仅作参考，当前要求优先，不改变权限。\n" + notes + "\n\n"
            prompt = prefix + prompt
            if data.get("chat"):
                data["prompt"] = prefix + data["prompt"]
        if provider == "offline":
            raise ValueError("请先选择模型，或输入 /files 等本地命令")
        if provider not in ("configured", "api", "local"):
            if data.get("resume"):
                raise ValueError("请选择原来的 API 连接来继续检查点")
            try:
                readonly = plan.intent == "inspect"
                answer = self.cli_reply(data, prompt, readonly, permission == "full" and not readonly)
            except ExecutionFailure as exc:
                if exc.diagnostic["code"] == "not_installed":
                    self.pool.mark_missing(provider)
                raise
            self.emit("agent.message", dict(content=answer))
            return "sent" if provider == "t3" else "completed_unverified"
        client, model = connections.endpoint(data)
        with client:
            cp = RunCheckpoint(ws).load()
            resume = bool(data.get("resume"))
            if cp and cp["status"] not in TERMINAL_STATUSES and not resume:
                raise ValueError("存在未结束任务，请续跑或归档检查点")
            if resume:
                if not cp or cp["status"] in TERMINAL_STATUSES:
                    raise ValueError("没有待续跑的任务")
                settings = cp["settings"]
                if (
                    settings.get("ROUTER_ACCOUNT") != data.get("account")
                    or (data.get("run_id") and cp["run_id"] != data["run_id"])
                    or not settings.get("DESKTOP")
                    or settings.get("PROVIDER_URL") != str(client.base_url)
                    or settings["MODEL"] != model
                ):
                    raise ValueError("只能用原服务和模型继续桌面任务")
                plan, prompt = ExecutionPlan(**cp["plan"]), cp["prompt"]
                if permission == "readonly" and plan.intent != "inspect":
                    raise ValueError("原任务允许修改，无法以只读模式继续")
            prior = cp["metrics"]["total_tokens"] if resume else 0
            remaining = data.get("remaining")
            cap = min(180000, prior + remaining) if remaining is not None else 180000
            settings = dict(
                ROUTER_ACCOUNT=data.get("account"),
                COMPACT_DEEPSEEK=bool(data.get("account") and data.get("compact")),
                MODEL=model,
                PROVIDER_URL=str(client.base_url),
                DESKTOP=True,
                CHECK_SOURCE=True,
                VERIFY_COMMAND="",
                MAX_AGENT_ITERATIONS=20,
                MAX_TOTAL_TOKENS=cap,
                INTERACTIVE_APPROVAL=False,
            )
            if data.get("chat") and not resume:
                return self.chat(data, client, settings, history)
            if data.get("child"):
                tracker = TelemetryTracker(ws)

                def check_stop():
                    if self._stop_event.is_set():
                        raise RunPaused("已停止委派")

                ctx = RunContext(
                    ws,
                    settings,
                    tracker,
                    client,
                    on_event=self.emit,
                    safe_point=check_stop,
                )
                try:
                    with bind_run(ctx):
                        import tools
                        result = tools.delegate_task(prompt, "reviewer")
                        if not result or result.startswith(("[error]", "[sub-agent")):
                            raise ValueError("子任务没有返回完整结果")
                    return "completed_unverified"
                finally:
                    data["_debit"] = tracker.total_tokens
            from harness import HarnessV3
            from profiles import get_profile
            runner = HarnessV3(
                get_profile(plan.profile_name),
                plan,
                workspace=ws,
                settings=settings,
                client=client,
                user_memory_path=self.home / "preferences.json",
                on_event=self.emit,
                approve_command=self.request_approval,
                ask_user=self.request_input,
                refusal=lambda: getattr(self,"decision_note",""),
                poll_steer=self._poll_steer,
            )
            try:
                return runner.run(
                    prompt, continue_run=resume, should_preempt=self._stop_event.is_set
                )["outcome"]
            finally:
                data["_debit"] = max(0, runner.telemetry.total_tokens - prior)

    def launch(self, data):
        self.notes = str(data.pop("savedNotes", "") or "")[:3400]
        permission = permission_for(data)
        context = data.get("context") or []
        files = data.pop("attachmentData", [])
        if files and (data.get("resume") or data.get("ticket") or data.get("prompt","").strip().startswith("/")):
            raise ValueError("附件只能随本轮普通消息发送")
        audio = any(a.get("audio") for a in files)
        if audio and data.get("provider") not in {"api", "local", "configured", "router"}:
            raise ValueError("此客户端不接收声音，请选择支持音频输入的 API 或将视频切换为仅画面")
        vision = any(a.get("mime") in attachments.IMAGES for a in files)
        if vision and data.get("provider") not in attachments.VISION | {"router"}:
            raise ValueError("此客户端未接通图片输入，请选择 Codex 或多模态 API")
        quick = data.get("provider") == "router" and data.get("autoDispatch") is True
        goal = data.get("goalRun")
        if goal and (not quick or files or not isinstance(goal, dict)):
            raise ValueError("持续目标仅支持自动分流，暂不接收附件")
        chat = (not goal and (quick or data.get("provider") != "router") and not data.get("resume")
                and not data.get("prompt", "").strip().startswith("/")
                and (conversation_only(data.get("prompt", "").strip()) or
                     (bool(files) and attachment_question(data.get("prompt", "")))))
        if data.get("provider") == "router":
            if quick:
                if data.get("ticket") or data.get("resume"):
                    raise ValueError("续跑和指定委派请使用原路由")
                # No preview/approval gap on quick send. Rank once, then bind history.
                # Each stage still reserves its selected account before execution.
                goal_args = {}
                if goal:
                    if type(goal.get("rounds")) is not int or not 1 <= goal["rounds"] <= 1000:
                        raise ValueError("每批迭代次数须为 1 至 1000")
                    goal_args = dict(goal=self.board.goal(goal["id"])["id"], index=goal["index"])
                task = self._prepare_task(dict(
                    prompt=data["prompt"], mode=data.get("mode", "auto"),
                    pin=data.get("pin", "auto"), **goal_args,
                    readonly=chat or permission == "readonly", flow="single",
                    vision=vision, audio=audio, direct_chat=chat,
                ))
                data = dict(task, provider="router", steps=self.pool.plan(task, quick=True)["steps"])
                data["context"] = context
            else:
                data = self.redeem(data)
                chat = data.get("direct_chat", False)
        else:
            self.ticket = None
            data = {
                k: v
                for k, v in data.items()
                if k
                in {
                    "prompt",
                    "provider",
                    "mode",
                    "context",
                    "model",
                    "url",
                    "key",
                    "resume",
                    "readonly",
                    "permission",
                }
            }
        prior_messages(data.get("context"))
        if chat:
            data["chat"] = True
            data["permission"] = "readonly"
        if permission == "readonly" or chat:
            data["readonly"] = True
        if not data.get("prompt", "").strip():
            raise ValueError("任务不能为空")
        plan = plan_for(dict(data, prompt=data.get("subject") or data["prompt"]))
        self._running = True
        self._stop_event.clear()
        self._poll_steer()

        def work():
            started = time.perf_counter()
            details = {}
            token = None
            try:
                if files:
                    bundle = attachments.prepare(files)
                    files.clear()
                    token = attachments.active.set(bundle)
                    note = f"已准备 {len(bundle.images)} 张图片 · {len(bundle.audio)} 条音轨 · {len(bundle.docs)} 份文档或压缩包"
                    for _, sound in bundle.audio:
                        note += " · 音轨 " + "、".join(f"{a:.2f}–{b:.2f} 秒" for a, b in sound["ranges"])
                    if bundle.partial:
                        note += " · 仅发送部分摘录，内容有截断"
                    self.emit("attachments.ready", dict(note=note))
                if goal:
                    status = self.run_goal(data, goal["rounds"], plan_for)
                else:
                    status = self.dispatch(data, plan)
            except (RunPaused, BudgetExceededError) as exc:
                status = "paused"
                details["error"] = str(exc)
                if isinstance(exc, RunPreempted):
                    details["preempted"] = getattr(exc, "run_id", None)
                    details["error"] = "已在安全点暂停"
            except Exception as exc:
                status = "error"
                failure = exc if isinstance(exc, ExecutionFailure) else api_failure(exc)
                if failure:
                    details["diagnostic"] = failure.diagnostic
                    details["error"] = str(failure)
                else:
                    details["error"] = public_error(exc, data.get("key")).removeprefix("RuntimeError · ")
                for key in self.pool.keys.values():
                    if key:
                        details["error"] = details["error"].replace(key, "***")
            finally:
                if token is not None:
                    attachments.active.reset(token)
                self._edits.clear()
                self._running = False
                result = dict(status=status, ms=round((time.perf_counter() - started) * 1000), **details)
                if hasattr(self, "completed"):
                    self.completed(self.session_id, result)
                else:
                    send(event="done", data=result)

        self._run_thread = threading.Thread(target=work, daemon=True)
        self._run_thread.start()
        return asdict(plan)

    def handle(self, op, data):
        if op == "restoreKeys":
            with self.pool.mutex:
                for r in data["saved"]:
                    k = r["routerId"]
                    item = self.pool.db["custom"].get(k)
                    if (item and all(item[x] == r.get(x) for x in ("provider", "model"))
                            and item["url"].rstrip("/") == r.get("url", "").rstrip("/")):
                        self.pool.keys[k] = r["key"]
            return True
        if op == "plan":
            from routerlab import strategy
            result = asdict(plan_for(data))
            text = data["prompt"].strip()
            result["chat"] = conversation_only(text) or bool(data.get("attachments") and attachment_question(text))
            if data.get("provider", "router") == "router" and not result["chat"]:
                role, details, _ = strategy.classify(text[:6000], strategy.DEFAULTS)
                learned = next((r for r in details["reasons"] if r["label"].startswith("SVM")), None)
                result["roleHint"] = dict(id=role, label=strategy.ROLES[role],
                                          source="本机 SVM" if learned else "本机规则")
            return result
        if op == "stop":
            return self.stop_run()
        if op == "approve":
            if "choice" in data:
                return self.decide(data.get("id"), data["choice"], data.get("answer",""), data.get("kind"))
            return self.resolve_approval(data.get("id"), data.get("allow"))
        if op == "steer":
            return self.steer(data["prompt"])
        if op == "read":
            # Preview is read-only and may run while the agent works.
            p = self._resolve_ws_file(data["path"])
            if not p.is_file() or p.stat().st_size > 512000:
                raise ValueError("仅支持 512 KB 内的 UTF-8 文本")
            with p.open("rb") as stream:
                revision = str(os.fstat(stream.fileno()).st_mtime_ns)
                raw = stream.read(512001)
            if len(raw) > 512000 or b"\0" in raw:
                raise ValueError("仅支持 512 KB 内的 UTF-8 文本")
            return dict(text=raw.decode("utf8"), mtime=revision)
        if self._running:
            raise ValueError("请先等待本轮执行完成")
        if op in ("board", "goal", "accounts", "account", "routePreview"):
            return self.control(op, data)
        if op == "info":
            return dict(
                clients=self.pool.clients(),
                model=config.MODEL,
                configured=bool(config.API_KEY),
                host=urlsplit(config.BASE_URL).hostname,
                workspace=str(self.active_workspace),
            )
        if op == "workspaceIdentity":
            st = self.active_workspace.stat()
            return dict(workspace=str(self.active_workspace),
                        projectKey=f"{st.st_dev}:{st.st_ino}" if st.st_ino else "")
        if op == "open":
            ws = Path(data["path"]).resolve()
            if not ws.is_dir():
                raise ValueError("目录不存在")
            if self.active_workspace != ws:
                if not hasattr(self, "project_busy") or not self.project_busy(self.active_workspace):
                    if 'tools' in sys.modules:
                        sys.modules['tools'].stop_dev_server(self.active_workspace)
                board = self.board_for(ws) if hasattr(self, "board_for") else Board(self.home, ws)
                self.active_workspace = ws
                self.board = board
                self.ticket = None
        if op in ("open", "files"):
            folders = []
            cp = RunCheckpoint(self.active_workspace).load()
            st = self.active_workspace.stat()
            files = [] if data.get("defer") else self.list_files(folders)
            # Keep new entries visible even beyond the tree's initial scan limit.
            if not data.get("defer") and (len(files) >= 400 or len(folders) >= 400):
                known = {item["path"] for item in files} | set(folders)
                for root, rel in getattr(self, "_new_entries", ()):
                    if root != self.active_workspace or rel in known:
                        continue
                    try:
                        p = self._resolve_ws_file(rel)
                        if p.is_dir():
                            folders.append(rel)
                        elif p.is_file():
                            files.append({"path": rel, "size": p.stat().st_size})
                    except (OSError, ValueError):
                        continue
            return dict(
                projectKey=f"{st.st_dev}:{st.st_ino}" if st.st_ino else "",
                files=files, folders=folders,
                workspace=str(self.active_workspace),
                routed=bool(cp and cp.get("settings", {}).get("ROUTER_ACCOUNT")),
                pending=(
                    cp["prompt"]
                    if cp and cp["status"] not in TERMINAL_STATUSES
                    and not (hasattr(self, "project_busy") and self.project_busy(self.active_workspace))
                    else None
                ),
            )
        if op == "archive":
            self.ticket = None
            from checkpoint import process_lock

            path = RunCheckpoint(self.active_workspace).path
            with process_lock(path.with_name("run.lock")):
                if "preempted" in data:
                    cp = RunCheckpoint(self.active_workspace).load()
                    if not cp or cp["status"] != "preempted" or cp["run_id"] != data["preempted"]:
                        raise ValueError("检查点已变化，已暂停插队")
                path.rename(path.with_name(f"archived-{time.time_ns()}.json"))
            return True
        if op == "createEntry":
            root = self.active_workspace
            if data.get("workspace") != str(root) or data.get("projectKey") != self.handle("workspaceIdentity", {})["projectKey"]:
                raise ValueError("项目已更换，请重新选择目录")
            parent, name = data["parent"], data["name"]
            for part in ([*parent.split("/")] if parent else []) + [name]:
                if (not part or part != part.strip() or part.endswith(".") or
                        re.search(r'[\\/:*?"<>|\x00-\x1f]', part) or
                        re.match(r"^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)", part, re.I) or
                        part.lower() == ".git" or part.lower().startswith(".harness")):
                    raise ValueError("请输入有效的单个文件或文件夹名")
            directory = self._resolve_ws_file(parent)
            if not directory.is_dir():
                raise ValueError("所选文件夹已不存在")
            p = directory / name
            try:
                if data.get("folder") is True:
                    p.mkdir()
                else:
                    with p.open("xb"):
                        pass
            except FileExistsError:
                raise ValueError("同名文件或文件夹已存在")
            rel = (parent + "/" if parent else "") + name
            recent = getattr(self, "_new_entries", [])
            self._new_entries = [(root, rel)] + [e for e in recent if e != (root, rel)][:63]
            return rel
        if op == "save":
            p = self._resolve_ws_file(data["path"])
            revision = str(p.stat().st_mtime_ns) if p.exists() else None
            if revision != data.get("mtime"):
                raise ValueError("文件已被修改，请重新载入后再编辑")
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(data["text"].encode("utf8"))
            return str(p.stat().st_mtime_ns)
        if op == "login":
            return connections.login(data["provider"])
        if op == "start":
            return self.launch(data)
        if op == "previewInfo":
            import tools
            command = tools.auto_detect_preview_command(self.active_workspace, 5173)
            return dict(available=bool(command), workspace=str(self.active_workspace),
                        kind="开发服务" if command and command.startswith("npm") else "静态网页")
        if op == "preview":
            if data.get("workspace") != str(self.active_workspace):
                raise ValueError("项目已变化，请重新启动预览")
            return self.start_preview()
        if op == "endPreview":
            return self.stop_preview()
        raise ValueError("未知操作")


if __name__ == "__main__":
    sys.stdin.reconfigure(encoding="utf8")
    sys.stdout.reconfigure(encoding="utf8")
    from session_hub import SessionHub
    desk = Desktop(Path(sys.argv[1]))
    desk.pool._discovery = _clients
    _discovery.shutdown(wait=False)
    hub = SessionHub(desk, send, public_error, conversation_only)
    for line in sys.stdin:
        request = json.loads(line)
        try:
            send(
                id=request["id"],
                result=hub.handle(request["op"], request.get("data") or {}),
            )
        except Exception as exc:
            send(id=request["id"], error=public_error(exc))
    hub.close()
    if 'tools' in sys.modules:
        for workspace in hub.boards:
            sys.modules['tools'].stop_dev_server(workspace)
