"""Local CLI sessions. Free-form prompts never enter a shell command line."""

import json
import re
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
from urllib.parse import urlsplit

import config

# executable, fixed login arguments, fixed generation arguments
CLIENTS = {
    "codex": (
        "codex",
        ["login"],
        ["exec", "--ephemeral", "--skip-git-repo-check", "--json"],
    ),
    "agy": ("agy", ["login"], ["--sandbox", "--disable-slash-commands", "--input-format", "stream-json", "--output-format", "stream-json", "--print="]),
    "gemini": ("gemini", [], ["-p", "Read the request from stdin."]),
    "cursor": ("cursor-agent", ["login"], ["--print", "--output-format", "text"]),
    "github": (
        "copilot",
        ["login"],
        ["-p", "Read the request from stdin.", "--no-ask-user"],
    ),
    "pi": ("pi", [], ["-p", "--no-session", "--no-mcp"]),
    "opencode": ("opencode", ["auth", "login"], ["run"]),
    "t3": (
        "t3",
        [],
        [
            "thread",
            "start",
            ".",
            "-",
            "--provider",
            "cursor",
            "--model",
            "default",
            "--json",
        ],
    ),
}


def locate(name):
    exe = shutil.which(CLIENTS[name][0])
    if name == "github" and not exe:
        return shutil.which("pi"), "pi"
    if name == "codex" and not exe and os.name == "nt":
        matches = list(
            (Path(os.getenv("LOCALAPPDATA") or Path.home() / "AppData/Local") / "OpenAI/Codex/bin").glob("*/codex.exe")
        )
        if matches:
            exe = str(max(matches, key=lambda p: p.stat().st_mtime))
    if name == "cursor" and not exe:
        exe = shutil.which("agent")
    return exe, name


def available():
    if os.name == "nt":
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=4) as workers:
            found = list(workers.map(locate, CLIENTS))
    else:
        found = map(locate, CLIENTS)
    return {k: actual if exe else None for k, (exe, actual) in zip(CLIENTS, found)}


def login(name):
    exe, actual = locate(name)
    if name == "t3":
        exe = str(
            Path(os.getenv("LOCALAPPDATA") or Path.home() / "AppData/Local") / "Programs/t3code/T3 Code (Beta).exe"
        )
        if not Path(exe).is_file():
            raise ValueError("请打开 T3 Code，在 Providers 中连接 Cursor")
    if not exe:
        raise ValueError("找不到客户端，请先安装 " + CLIENTS[name][0] + " 并重启应用")
    args = ["auth", "login", "github-copilot"] if actual != name else CLIENTS[name][1]
    subprocess.Popen(
        [exe, *args],
        cwd=Path.home(),
        stdin=None,
        stdout=None,
        stderr=None,
        creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0),
    )
    return "已打开客户端，请在官方窗口完成登录。"


def endpoint(data):
    from openai import OpenAI
    kind = data["provider"]
    if kind == "configured":
        url, key, model = config.BASE_URL, config.API_KEY, config.MODEL
    elif kind in ("api", "local"):
        url, key, model = (
            str(data.get(k) or "").strip() for k in ("url", "key", "model")
        )
    else:
        raise ValueError("未知模型来源")
    parsed = urlsplit(url)
    loopback = parsed.hostname in ("127.0.0.1", "localhost", "::1")
    if (
        not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or parsed.scheme not in (("https", "http") if loopback else ("https",))
    ):
        raise ValueError(
            "远程接口需要 HTTPS，本地可用 HTTP。请填写不含密钥的 Base URL。"
        )
    if kind == "local" and not loopback:
        raise ValueError("本地模型只连接回环地址")
    if not key and not loopback:
        raise ValueError("请填写该服务的 API Key")
    if not model:
        raise ValueError("缺少模型名称")
    return (
        OpenAI(api_key=key or "local", base_url=url, max_retries=0, timeout=90),
        model,
    )


def command(provider, readonly, model=None, *, full_access=False):
    if full_access and provider != "codex":
        raise ValueError("仅直连 Codex 支持完全访问")
    exe, actual = locate(provider)
    if not exe:
        raise ValueError("客户端未安装 " + CLIENTS[provider][0])
    args = CLIENTS[actual][2].copy()
    if model:
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._/-]{0,99}", model):
            raise ValueError("客户端模型名称无效")
        if provider == "t3":
            args[args.index("--model") + 1] = model
        elif provider in {"cursor", "codex", "agy"}:
            args.extend(["--model", model])
        else:
            raise ValueError("客户端不支持路由选模")
    if provider == "codex":
        sandbox = "read-only" if readonly else ("danger-full-access" if full_access else "workspace-write")
        args += ["--sandbox", sandbox, "-"]
    elif actual == "pi":
        args += [
            "--tools",
            "read,grep,find,ls" if readonly else "read,grep,find,ls,edit,write",
        ]
        if provider == "github":
            args += ["--provider", "github-copilot"]
    elif readonly:
        if actual == "cursor":
            args += ["--mode", "ask"]
        elif actual == "gemini":
            args += ["--approval-mode", "plan"]
        elif actual == "opencode":
            args += ["--agent", "plan"]
        elif actual == "agy":
            args[0:0] = ["--mode", "plan"]
        else:
            raise ValueError("此客户端没有已验证的只读模式，请改用 Codex 或 API。")
    return [exe, *args]


def cli_input(provider, prompt):
    if provider == "agy":
        # The CLI consumes one event per input line, including when the prompt spans lines.
        prompt = json.dumps({"event":"user","message":{"content":prompt}},ensure_ascii=False) + "\n"
    return prompt.encode("utf8")


def agy_result(raw, emit):
    final = None
    for line in raw.splitlines():
        try:
            frame = json.loads(line)
        except ValueError:
            continue
        if isinstance(frame, dict) and frame.get("event") == "result":
            final = frame.get("result")
    if not isinstance(final, dict):
        raise RuntimeError("Gemini 未返回完整的 result 事件")
    usage = final.get("usage") or {}
    if "input_tokens" in usage:
        emit("model.usage", dict(input=usage["input_tokens"], output=usage.get("output_tokens"),
                                **({"model":final["model"],"reportedModel":True} if final.get("model") else {}),
                                cached=usage.get("cache_read_tokens"), total=usage.get("total_tokens")))
    if final.get("status") != "SUCCESS":
        msg=final.get("error","")
        if "Eligibility check failed" in msg and not usage.get("total_tokens"):
            raise RuntimeError("Gemini 登录资格检查失败，未收到生成用量")
        raise RuntimeError("Gemini 未成功完成任务")
    reply = final.get("response")
    if not isinstance(reply, str) or not reply.strip():
        raise RuntimeError("Gemini 已结束，但未返回可显示的正文。请重新生成或切换模型。")
    return reply.strip()


def run_cli(provider, prompt, ws, readonly, stop, emit, model=None, *, isolated=False, timeout=900, full_access=False):
    from attachments import active, Bundle
    bundle = active.get()
    if bundle:
        prompt += bundle.instruction()
    with (bundle or Bundle()).cli_files() as images:
        return _run_cli(provider, prompt, ws, readonly, stop, emit, model, isolated, timeout, full_access, images)


def _run_cli(provider, prompt, ws, readonly, stop, emit, model, isolated, timeout, full_access, images):
    args = command(provider, readonly, model, full_access=full_access)
    if images:
        if provider != "codex":
            raise ValueError("当前客户端不支持图片输入")
        args[-1:] = [arg for image in images for arg in ("--image", image)] + ["--", "-"]
    if isolated and provider=="codex":
        args.insert(2,"--ignore-user-config")
    import tools
    env = (tools._command_env("python") if provider=="codex" else None) or os.environ.copy()
    for name in (
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        "HARNESS_MODEL",
        "AGENTFLOW_API_KEY",
    ):
        env.pop(name, None)
    from activity import ClientEvents, LiveOutput
    structured = provider in ("codex","agy")
    from execution_details import Snapshots
    snapshots=Snapshots(ws) if provider=="codex" and not readonly else None
    events = ClientEvents(provider,emit,ws,snapshots)
    with tempfile.TemporaryFile() as inp, tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        inp.write(cli_input(provider,prompt))
        inp.seek(0)
        proc = tools.WorkspaceProcess(
            args,
            cwd=ws,
            env=env,
            stdin=inp,
            stdout=subprocess.PIPE if structured else out,
            stderr=err,
            **tools._popen_kwargs(),
        )
        live = LiveOutput(proc.stdout,events) if structured else None
        deadline = time.monotonic() + timeout
        try:
            while proc.poll() is None:
                if live:
                    live.pump()
                if stop.wait(0.10) or time.monotonic() > deadline:
                    tools._kill_tree(proc)
                    tools._wait_after_kill(proc)
                    raise RuntimeError("已停止或超时，请检查已写入的文件")
        finally:
            if tools.IS_WINDOWS:
                proc.close_job()
            if live:
                live.pump(final=True)
                live.closed.set()
        if live:
            raw = (events.last or events.comment).strip()
        else:
            out.seek(0)
            raw = out.read(4000000).decode("utf8", "replace").strip()
        if provider == "agy" and (raw or not proc.returncode):
            raw=agy_result(raw,emit)
        if proc.returncode:
            raise RuntimeError(
                f"{provider} 退出码 {proc.returncode}，请检查登录、模型额度和项目授权。"
            )
    if provider == "t3":
        raw = (
            "已派发到 T3 → Cursor，审批、停止及结果请在 T3 查看。会话 "
            + json.loads(raw)["threadId"]
        )
    if not raw:
        raise RuntimeError("客户端没有返回文本。请检查客户端版本和登录状态。")
    return raw[-60000:]
