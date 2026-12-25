"""Read quotas via independent local CLIs and optional T3 RPC."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
import json
import math
import os
import re
import shutil
import subprocess
import threading
import time

from .native import agy_limits, codex_limits, epoch

HOME = Path(os.getenv("T3CODE_HOME") or Path.home() / ".t3")
C, X, G = "codex", "cursor", "antigravity-cli"
AGENTS = (C, X, G)
STALE = 1800
TTL = 180


def session(*args):
    path = HOME / "bin" / ("t3.cmd" if os.name == "nt" else "t3")
    exe = str(path) if path.is_file() else shutil.which("t3")
    if not exe:
        raise FileNotFoundError
    result = subprocess.run(
        [exe, "auth", "session", *args],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=5,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if result.returncode:
        raise RuntimeError("T3 session unavailable")
    return result.stdout


def snapshot(data):
    result = {}
    for item in data["providers"]:
        agent = item.get("instanceId")
        if agent not in AGENTS:
            continue
        auth = (item.get("auth") or {}).get("status")
        ready = (
            item.get("enabled") is True
            and item.get("status") in ("ready", "warning")
            and auth not in ("unauthenticated", "notAuthenticated", "signedOut")
        )
        limits = item.get("usageLimits") or {}
        windows = []
        for w in limits.get("windows", []):
            used = w.get("usedPercent")
            if not isinstance(used, (float, int)) or not math.isfinite(used):
                continue
            windows.append(
                dict(
                    id=w["id"],
                    label=w.get("label", ""),
                    at=epoch(limits.get("checkedAt")),
                    percent=round(max(0, min(100, 100 - used)), 3),
                    reset=epoch(w.get("resetsAt")),
                )
            )
        models = {}
        for m in item.get("models") or []:
            slug = m.get("slug")
            if slug:
                models[slug] = slug
                for alias in m.get("aliases") or []:
                    if isinstance(alias, str):
                        models.setdefault(alias, slug)
        result[agent] = dict(ready=ready, models=models, source="T3", windows=windows)
    for agent in AGENTS:
        result.setdefault(agent, dict(ready=False, models={}, source="T3", windows=[]))
    return result


def t3_limits():
    from websockets.sync.client import connect
    from websockets import __version__

    state = json.loads((HOME / "userdata/server-runtime.json").read_bytes())
    port = state["port"]
    if type(port) is not int or state["origin"] not in (
        f"http://127.0.0.1:{port}",
        f"http://localhost:{port}",
    ):
        raise ValueError("local T3 server required")
    # Scope and lifetime follow the T3 usage CLI. Never cache the ticket or return a full config.
    ticket = json.loads(
        session(
            "issue",
            "--scope",
            "orchestration:read",
            "--ttl",
            "1m",
            "--label",
            "Router Lab V2 usage",
            "--json",
        )
    )
    try:
        options = {"proxy": None} if int(__version__.split(".")[0]) >= 15 else {}
        with connect(
            f"ws://127.0.0.1:{port}/ws?orchestrationProtocol=2",
            additional_headers={"authorization": "Bearer " + ticket["token"]},
            open_timeout=5,
            close_timeout=2,
            max_size=24_000_000,
            **options,
        ) as ws:

            def rpc(i, method, **payload):
                ws.send(
                    json.dumps(
                        dict(
                            _tag="Request",
                            id=str(i),
                            tag=method,
                            payload=payload,
                            headers=[],
                        )
                    )
                )
                response = json.loads(ws.recv(timeout=4))
                if (
                    str(response.get("requestId")) != str(i)
                    or response.get("exit", {}).get("_tag") != "Success"
                ):
                    raise RuntimeError("T3 RPC unavailable")
                return response["exit"]["value"]

            first = rpc(1, "server.getConfig")
            result = snapshot(first)
            prefs = first.get("settings", {}).get("providerInstances", {})
            changed = False
            for i, agent in enumerate((C, X), 2):
                a = result[agent]
                if (
                    a["ready"]
                    and prefs.get(agent, {}).get("usageAccess") == "allowed"
                    and time.time() - max((w["at"] for w in a["windows"]), default=0)
                    > 300
                ):
                    try:
                        rpc(
                            i,
                            "server.refreshProviders",
                            instanceId=agent,
                            limitsOnly=True,
                            fresh=True,
                        )
                        changed = True
                    except Exception:
                        return result
            if changed:
                try:
                    return snapshot(rpc(4, "server.getConfig"))
                except Exception:
                    pass
            return result
    finally:
        sid = ticket.get("sessionId", "")
        if re.fullmatch(r"[\w:-]{1,160}", sid):
            try:
                session("revoke", sid)
            except Exception:
                pass  # one-minute expiration if the server exited


def read(publish=None):
    """Publish immutable snapshots while slower providers are still running."""
    providers = {}
    native = {}
    jobs = {C: codex_limits, G: agy_limits}
    if (HOME / "userdata/server-runtime.json").is_file():
        jobs["t3"] = t3_limits
    pending = set(jobs)

    def snapshot():
        combined = {**providers, **native}
        waiting = [k for k in AGENTS if k in pending or ("t3" in pending and k not in native)]
        return dict(providers=combined, pending=waiting, notes=[], at=int(time.time()))

    if publish:
        publish(snapshot())
    with ThreadPoolExecutor(max_workers=3) as pool:
        futures = {pool.submit(job): agent for agent, job in jobs.items()}
        for done in as_completed(futures):
            agent = futures[done]
            pending.remove(agent)
            try:
                data = done.result()
                if agent == "t3":
                    providers = data
                elif agent == C:
                    native[C] = dict(ready=True, models={}, source="Codex CLI", windows=data)
                else:
                    windows = [dict(w, id="gemini" if w["name"].startswith("Gemini") else "3p",
                                    label=w["name"]) for w in data]
                    native[G] = dict(ready=True, models={}, source="agy", windows=windows)
            except Exception:
                # No raw CLI output (it may contain account details). Each card
                # reports its own missing source or the time of the cached data.
                pass
            if publish:
                publish(snapshot())
    return snapshot()


class Cache:
    def __init__(self):
        self.lock = threading.Lock()
        self.data = {"at": 0, "providers": {}, "notes": []}
        self.busy = False

    def load(self):
        previous = self.data["providers"]

        def publish(fresh):
            for agent, last in previous.items():
                if not last.get("windows"):
                    continue
                item = fresh["providers"].get(agent, {"ready": None, "models": {}})
                if not item.get("windows"):
                    fresh["providers"][agent] = dict(
                        item, windows=last["windows"], source=last["source"], cached=True
                    )
            with self.lock:
                self.data = fresh

        try:
            read(publish)
        finally:
            with self.lock:
                self.busy = False

    def get(self, force=False):
        with self.lock:
            if not self.busy and time.time() - self.data["at"] > (5 if force else TTL):
                self.busy = True
                threading.Thread(target=self.load, daemon=True).start()
            return dict(self.data, busy=self.busy)


cache = Cache()


def relevant(agent, model, data, now):
    a = data.get("providers", {}).get(agent, {})
    models = a.get("models", {})
    slug = models.get(model, model)
    windows = a.get("windows", [])
    if agent == X:
        pool = (
            "autoPercentUsed"
            if slug in ("default", "auto") or slug.startswith(("composer", "grok-"))
            else "apiPercentUsed"
        )
        windows = [w for w in windows if w["id"] == pool]
    if agent == G and a.get("source") == "agy":
        pool = "gemini" if slug.startswith("gemini") else "3p"
        windows = [w for w in windows if w["id"] == pool]
    valid = [
        w
        for w in windows
        if -60 <= now - w["at"] <= STALE and (not w["reset"] or w["reset"] > now)
    ]
    reason = ""
    if a.get("ready") is False:
        reason = "提供方未就绪"
    elif models and model not in models:
        reason = "模型未列出"
    elif any(w["percent"] <= 0 for w in valid):
        reason = "额度已用尽"
    elif any(
        w["percent"] <= 0 and (not w["reset"] or w["reset"] > now) for w in windows
    ):
        reason = "上次用尽，等待刷新"
    source = a.get("source", "未知") + (" · 上次成功读取" if a.get("cached") else "")
    return dict(
        source=source,
        pending=agent in data.get("pending", AGENTS if data.get("busy") else ()),
        blocked=reason,
        windows=valid,
        known=bool(valid),
        cached=bool(a.get("cached")),
        stale=bool(windows and not valid),
        model=model,
    )
