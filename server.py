#!/usr/bin/env python3
"""
Harness v2 Interactive Workbench Server (Cursor / Copilot-style Web IDE).

Zero extra web framework dependencies — built directly on Python's stdlib
`http.server.ThreadingHTTPServer` so it runs cleanly in ANY Python 3.10+
environment (system Python, venv, or Conda) with no extra installs required.

Networking guarantees:
  1. The Workbench UI binds strictly to loopback `127.0.0.1` on a fixed
     reserved port (`config.HARNESS_UI_PORT`, default `8787`).
  2. At startup, the UI port is permanently reserved in `ports.port_registry`.
  3. Any interactive web app generated or previewed by the agent is launched
     strictly on loopback `127.0.0.1` using a separate dynamically allocated
     free port (skipping the fixed UI port AND any already-occupied ports).

Usage:
  python harness.py --serve
  python server.py --port 8787
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import queue
import re
import subprocess
import threading
import time
from collections import deque
from dataclasses import asdict
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from uuid import uuid4

import config
import ports
from checkpoint import RunCheckpoint, RunPaused, RunPreempted, TERMINAL_STATUSES, read_json_snapshot
from run_context import RunContext, bind_run
from memory import MemoryStore
from protocol import MessageBus
from router import ExecutionPlan, route_task

log = logging.getLogger("harness.ui")

UI_HTML_PATH = Path(__file__).resolve().parent / "ui" / "index.html"
_SKIP_TREE_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", ".pytest_cache"}


class WorkbenchRuntime:
    """Thread-safe controller bridging the stdlib HTTP/SSE web UI and HarnessV2."""

    def __init__(
        self,
        workspace_root: str | Path | None = None,
        ui_port: int | None = None,
        user_memory_path: str | Path | None = None,
        client=None,
    ):
        self.ui_host = ports.LOOPBACK_HOST
        self.ui_port = int(ui_port if ui_port is not None else config.HARNESS_UI_PORT)
        ports.port_registry.reserve_port(self.ui_port)

        self.workspace_root = Path(workspace_root or config.WORKSPACE).resolve()
        self.workspace_root.mkdir(parents=True, exist_ok=True)
        self.active_workspace = self.workspace_root
        self.user_memory_path = user_memory_path
        self._injected_client = client

        self._lock = threading.RLock()
        self._running = False
        self._stop_event = threading.Event()
        self._steer_queue: queue.Queue[str] = queue.Queue()
        self._run_thread: threading.Thread | None = None
        self._current_run_meta: dict = {}
        self._latest_metrics: dict = {}

        # Event ring buffer + thread-safe SSE subscriber queues
        self._journal = self.workspace_root / ".harness" / "ui_events.jsonl"
        self._events = deque(self._journal_events(0), maxlen=500)
        self._event_seq = self._events[-1]["seq"] if self._events else 0
        self._subscribers: list[queue.Queue] = []

        # Human-in-the-loop Safety Gate approvals
        self._approvals: dict[str, dict] = {}

    # ------------------------------------------------------------------
    # Event broadcasting (worker thread -> SSE handler threads)
    # ------------------------------------------------------------------
    def _journal_events(self, cursor: int):
        if not self._journal.exists():
            return
        with self._journal.open(encoding="utf-8", errors="replace") as file:
            for line in file:
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if event["seq"] > cursor:
                    yield event

    def events_after(self, cursor: int) -> list[dict]:
        with self._lock:
            if self._events and cursor < self._events[0]["seq"] - 1:
                return list(self._journal_events(cursor))
            return [event for event in self._events if event["seq"] > cursor]

    def emit(self, event_type: str, payload: dict) -> dict:
        with self._lock:
            ev = {
                "seq": self._event_seq + 1,
                "ts": time.time(),
                "type": event_type,
                "payload": payload,
            }
            self._journal.parent.mkdir(parents=True, exist_ok=True)
            with self._journal.open("a+b") as file:
                if file.tell():
                    file.seek(-1, os.SEEK_END)
                    if file.read(1) != b"\n":
                        file.write(b"\n")
                file.write((json.dumps(ev, ensure_ascii=False) + "\n").encode())
            self._event_seq = ev["seq"]
            self._events.append(ev)
            if event_type in ("telemetry.update", "run.completed") and isinstance(payload.get("metrics"), dict):
                self._latest_metrics = payload["metrics"]
            subs = list(self._subscribers)

        for q in subs:
            try:
                q.put_nowait(None)
            except queue.Full:
                pass  # A pending notification already covers all journaled events.
        return ev

    def subscribe(self, cursor: int = 0) -> tuple[list[dict], queue.Queue]:
        q: queue.Queue = queue.Queue(maxsize=1)
        with self._lock:
            history = self.events_after(cursor)
            self._subscribers.append(q)
        return history, q

    def unsubscribe(self, q: queue.Queue) -> None:
        with self._lock:
            self._subscribers = [sub for sub in self._subscribers if sub is not q]

    # ------------------------------------------------------------------
    # Safety Gate human-in-the-loop approval callback
    # ------------------------------------------------------------------
    def request_approval(self, command: str, reason: str, timeout: float = 120.0) -> bool:
        approval_id = uuid4().hex[:10]
        gate = threading.Event()
        entry = {
            "id": approval_id,
            "command": command,
            "reason": reason,
            "event": gate,
            "approved": False,
            "created_at": time.time(),
        }
        with self._lock:
            self._approvals[approval_id] = entry

        self.emit("approval.requested", {
            "id": approval_id,
            "command": command,
            "reason": reason,
        })
        decided = gate.wait(timeout=timeout)
        with self._lock:
            entry = self._approvals.pop(approval_id, entry)
        approved = bool(decided and entry.get("approved"))
        self.emit("approval.resolved", {
            "id": approval_id,
            "approved": approved,
            "timed_out": not decided,
        })
        return approved

    def resolve_approval(self, approval_id: str, approved: bool) -> bool:
        with self._lock:
            entry = self._approvals.get(approval_id)
            if not entry:
                return False
            entry["approved"] = bool(approved)
            entry["event"].set()
            return True

    def list_pending_approvals(self) -> list[dict]:
        with self._lock:
            return [
                {"id": k, "command": v["command"], "reason": v["reason"], "created_at": v["created_at"]}
                for k, v in self._approvals.items()
            ]

    # ------------------------------------------------------------------
    # Workspaces & Files
    # ------------------------------------------------------------------
    def _resolve_ws_file(self, rel_path: str) -> Path:
        ws = self.active_workspace.resolve()
        target = (ws / rel_path).resolve()
        if not target.is_relative_to(ws):
            raise ValueError(f"Path escapes active workspace: {rel_path}")
        return target

    def list_workspaces(self) -> list[dict]:
        root = self.workspace_root
        items: list[dict] = []
        seen: set[Path] = set()

        def _entry(p: Path) -> dict:
            cp = RunCheckpoint(p).load()
            return {
                "name": p.name if p != root else f"{root.name} (root)",
                "path": str(p),
                "active": p.resolve() == self.active_workspace.resolve(),
                "status": cp["status"] if cp else "idle",
                "phase": cp["phase"] if cp else "",
                "has_checkpoint": bool(cp),
            }

        if root.exists():
            subdirs = sorted(
                (d for d in root.iterdir() if d.is_dir() and not d.name.startswith(".")),
                key=lambda d: d.stat().st_mtime,
                reverse=True,
            )
            for d in subdirs:
                seen.add(d.resolve())
                items.append(_entry(d))

        if self.active_workspace.resolve() not in seen:
            items.insert(0, _entry(self.active_workspace))
        if root.resolve() not in seen and root.resolve() != self.active_workspace.resolve():
            items.append(_entry(root))
        return items

    def select_workspace(self, path: str | None = None, create_name: str | None = None) -> Path:
        with self._lock:
            if self._running:
                raise RuntimeError("Cannot switch workspace while a run is active.")
            if create_name:
                slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", create_name.strip()).strip("-") or "project"
                ts = datetime.now().strftime("%Y%m%d-%H%M%S")
                ws = (self.workspace_root / f"{ts}_{slug}").resolve()
                ws.mkdir(parents=True, exist_ok=True)
            elif path:
                ws = Path(path).resolve()
                ws.mkdir(parents=True, exist_ok=True)
            else:
                ws = self.workspace_root
            self.active_workspace = ws
            self._latest_metrics = self._load_saved_metrics(ws)
        self.emit("workspace.changed", {"workspace": str(ws)})
        return ws

    def _load_saved_metrics(self, ws: Path) -> dict:
        mpath = ws / ".harness" / "metrics.json"
        if mpath.exists():
            try:
                return json.loads(mpath.read_text(encoding="utf-8"))
            except Exception:
                pass
        cp = RunCheckpoint(ws).load()
        if cp and isinstance(cp.get("metrics"), dict):
            return cp["metrics"]
        return {}

    def list_files(self, folders=None) -> list[dict]:
        ws = self.active_workspace.resolve()
        if not ws.exists():
            return []
        result: list[dict] = []
        for root, dirs, files in os.walk(ws):
            dirs[:] = sorted(d for d in dirs if d not in _SKIP_TREE_DIRS and not d.startswith(".harness"))
            if folders is not None:
                for d in dirs:
                    if len(folders) >= 400:
                        break
                    folders.append((Path(root) / d).relative_to(ws).as_posix())
            for f in sorted(files):
                if f == "_dev_server.log":
                    continue
                fp = Path(root) / f
                rel = str(fp.relative_to(ws)).replace("\\", "/")
                try:
                    size = fp.stat().st_size
                except OSError:
                    size = 0
                result.append({"path": rel, "size": size})
                if len(result) >= 400:
                    return result
        return result

    def read_file(self, rel_path: str) -> dict:
        p = self._resolve_ws_file(rel_path)
        if not p.exists() or not p.is_file():
            raise FileNotFoundError(f"File not found: {rel_path}")
        raw = p.read_bytes()
        if len(raw) > 512_000:
            text = raw[:512_000].decode("utf-8", errors="replace") + "\n\n... [truncated at 512KB]"
            truncated = True
        else:
            text = raw.decode("utf-8", errors="replace")
            truncated = False
        return {"path": rel_path, "content": text, "size": len(raw), "truncated": truncated}

    def write_file(self, rel_path: str, content: str) -> dict:
        p = self._resolve_ws_file(rel_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
        self.emit("file.saved", {"path": rel_path, "size": len(content)})
        return {"path": rel_path, "size": len(content)}

    def git_diff(self) -> dict:
        ws = self.active_workspace.resolve()
        def git(*args):
            return subprocess.run(
                ["git", "--no-pager", "-c", "core.quotepath=false", *args], cwd=ws,
                stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8", errors="replace",
                env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"},
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=10, check=True,
            ).stdout
        try:
            if not (ws / ".git").exists() and not any((p / ".git").exists() for p in ws.parents):
                return {"initialized": False, "status": "", "diff": ""}
            status = git("status", "--short", "--", ".")
            if not status:
                return {"initialized": True, "status": "", "diff": ""}
            parts = [git("diff", "--relative", "--no-ext-diff", "--no-textconv", *opts, "--", ".")
                     for opts in (["--cached"], [])]
            return {"initialized": True, "status": status, "diff": "".join(parts)[:200_000]}
        except Exception as exc:
            return {"initialized": True, "status": "", "diff": f"[error] {getattr(exc, 'stderr', '') or exc}"}

    # ------------------------------------------------------------------
    # Run lifecycle (background worker + live steer + checkpoint pause)
    # ------------------------------------------------------------------
    def _poll_steer(self) -> list[str]:
        msgs: list[str] = []
        while True:
            try:
                msgs.append(self._steer_queue.get_nowait())
            except queue.Empty:
                break
        return msgs

    def steer(self, message: str) -> bool:
        msg = (message or "").strip()
        if not msg:
            return False
        with self._lock:
            if not self._running:
                return False
            self._steer_queue.put(msg)
        self.emit("steer.queued", {"message": msg})
        return True

    def stop_run(self) -> bool:
        with self._lock:
            if not self._running:
                return False
            self._stop_event.set()
            for entry in self._approvals.values():
                entry["approved"] = False
                entry["event"].set()
        self.emit("run.stopping", {"reason": "User requested pause/stop"})
        return True

    def start_run(self, payload: dict, *, continue_run: bool = False) -> dict:
        with self._lock:
            if self._running:
                raise RuntimeError("A Harness run is already in progress. Steer or stop it first.")

            self._running = True
            previous_workspace = self.active_workspace
            try:
                return self._start_run(payload, continue_run)
            except BaseException:
                self._running = False
                self.active_workspace = previous_workspace
                raise

    def _start_run(self, payload: dict, continue_run: bool) -> dict:
        import tools
        from harness import HarnessV3, _runtime_settings
        from profiles import get_profile
        settings = _runtime_settings()
        prompt = str(payload.get("prompt") or "").strip()
        mode = str(payload.get("mode") or config.HARNESS_MODE)
        profile_override = payload.get("profile") or None
        new_workspace = bool(payload.get("new_workspace", False))
        auto_preview = bool(payload.get("auto_preview", True))

        if continue_run:
            ws = self.active_workspace.resolve()
            cp = RunCheckpoint(ws).load()
            if not cp or cp.get("status") in TERMINAL_STATUSES:
                raise ValueError(f"No unfinished checkpoint found in {ws}")
            prompt = cp["prompt"]
            plan = ExecutionPlan(**cp["plan"])
            settings.update(cp.get("settings") or {})
            # Allow user to raise budget/iteration limits or toggle approval when continuing
            if "interactive_approval" in payload:
                settings["INTERACTIVE_APPROVAL"] = bool(payload["interactive_approval"])
            if payload.get("max_cost") not in (None, ""):
                settings["MAX_COST_USD"] = float(payload["max_cost"])
            if payload.get("max_iterations") not in (None, ""):
                settings["MAX_AGENT_ITERATIONS"] = int(payload["max_iterations"])
        else:
            if not prompt:
                raise ValueError("Prompt cannot be empty.")
            if not config.API_KEY and self._injected_client is None:
                raise ValueError("OPENAI_API_KEY is not configured in .env or environment.")

            if new_workspace:
                slug = re.sub(r"[^a-z0-9]+", "-", prompt.lower().strip())[:36].strip("-") or "task"
                ts = datetime.now().strftime("%Y%m%d-%H%M%S")
                ws = (self.workspace_root / f"{ts}_{slug}_{uuid4().hex[:6]}").resolve()
                ws.mkdir(parents=True, exist_ok=True)
                self.active_workspace = ws
            else:
                ws = self.active_workspace.resolve()
                cp = RunCheckpoint(ws).load()
                if cp and cp.get("status") not in TERMINAL_STATUSES:
                    raise ValueError(
                        "Active workspace has an unfinished run. Click 'Continue Checkpoint' or check 'New WS'."
                    )

            settings["ENABLE_PLANNER"] = not bool(payload.get("disable_planner", False))
            settings["ENABLE_CONTRACT"] = not bool(payload.get("disable_contract", False))
            settings["ENABLE_EVALUATOR"] = not bool(payload.get("disable_evaluator", False))
            settings["ENABLE_OBSERVATION_MASKING"] = not bool(payload.get("disable_masking", False))
            settings["ENABLE_ANXIETY_DETECTION"] = not bool(payload.get("disable_anxiety", False))
            settings["INTERACTIVE_APPROVAL"] = bool(payload.get("interactive_approval", False))
            if payload.get("max_cost") not in (None, ""):
                settings["MAX_COST_USD"] = float(payload["max_cost"])
            if payload.get("max_iterations") not in (None, ""):
                settings["MAX_AGENT_ITERATIONS"] = int(payload["max_iterations"])

            resuming_existing = (ws / ".git").exists() or any(
                p.name != ".harness" for p in ws.iterdir()
            ) if ws.exists() else False
            with bind_run(RunContext(ws, settings)):
                plan = route_task(prompt, requested_mode=mode, profile_override=profile_override,
                                  resuming_existing=resuming_existing)

        with self._lock:
            self._stop_event.clear()
            while not self._steer_queue.empty():
                try:
                    self._steer_queue.get_nowait()
                except queue.Empty:
                    break
            self._current_run_meta = {
                "prompt": prompt,
                "mode": plan.mode,
                "profile": plan.profile_name,
                "intent": plan.intent,
                "workspace": str(ws),
                "continue_run": continue_run,
                "started_at": time.time(),
            }

        self.emit("user.prompt", {
            "prompt": prompt,
            "mode": plan.mode,
            "profile": plan.profile_name,
            "workspace": str(ws),
            "continue_run": continue_run,
        })

        def _worker():
            try:
                harness = HarnessV3(
                    get_profile(plan.profile_name),
                    plan,
                    workspace=ws,
                    user_memory_path=self.user_memory_path,
                    client=self._injected_client,
                    on_event=self.emit,
                    poll_steer=self._poll_steer,
                    keep_preview_alive=True,
                    settings=settings,
                    approve_command=self.request_approval,
                )
                harness.run(
                    prompt,
                    continue_run=continue_run,
                    should_preempt=self._stop_event.is_set,
                )
                if auto_preview and not tools.get_preview_server_info(ws)["running"]:
                    if tools.auto_detect_preview_command(ws, 0):
                        self.start_preview(workspace=ws)
            except (RunPaused, RunPreempted) as exc:
                self.emit("run.stopped", {"reason": str(exc), "resumable": True})
            except Exception as exc:
                log.exception("Harness UI worker failed")
                self.emit("run.error", {"error": f"{type(exc).__name__}: {exc}"})
            finally:
                with self._lock:
                    self._running = False
                self.emit("files.updated", {"workspace": str(ws)})

        self._run_thread = threading.Thread(target=_worker, name="harness-ui-worker", daemon=True)
        self._run_thread.start()
        return dict(self._current_run_meta)

    # ------------------------------------------------------------------
    # Preview server on a guaranteed non-conflicting loopback 127.0.0.1 port
    # ------------------------------------------------------------------
    def start_preview(
        self,
        command: str | None = None,
        preferred_port: int | None = None,
        workspace: Path | None = None,
    ) -> dict:
        ws = (workspace or self.active_workspace).resolve()
        import tools
        raw = tools.start_preview_server(start_command=command or None, preferred_port=preferred_port,
                                         startup_wait=6, workspace=ws)

        if raw.startswith("[error]"):
            raise RuntimeError(raw)
        info = tools.get_preview_server_info(self.active_workspace)
        self.emit("preview.started", info)
        return info

    def stop_preview(self) -> dict:
        import tools
        msg = tools.stop_dev_server(self.active_workspace)
        info = tools.get_preview_server_info(self.active_workspace)
        self.emit("preview.stopped", {"message": msg, **info})
        return {"message": msg, **info}

    # ------------------------------------------------------------------
    # Status snapshot
    # ------------------------------------------------------------------
    def status(self) -> dict:
        import tools
        from harness import _runtime_settings
        ws = self.active_workspace.resolve()
        cp = RunCheckpoint(ws).load()
        # Polling must never initialize or replace a running worker's board.
        try:
            bus_state = read_json_snapshot(ws / ".harness" / "state.json")
        except FileNotFoundError:
            bus_state = {}
        with self._lock:
            metrics = self._latest_metrics or self._load_saved_metrics(ws)
            return {
                "ui": {
                    "host": self.ui_host,
                    "port": self.ui_port,
                    "url": f"http://{self.ui_host}:{self.ui_port}",
                },
                "model": config.MODEL,
                "api_key_configured": bool(config.API_KEY or self._injected_client is not None),
                "workspace": str(ws),
                "workspace_root": str(self.workspace_root),
                "running": self._running,
                "current_run": dict(self._current_run_meta),
                "checkpoint": {
                    "status": cp.get("status"),
                    "phase": cp.get("phase"),
                    "round": cp.get("round"),
                    "reason": cp.get("reason"),
                    "resumable": bool(cp and cp.get("status") not in TERMINAL_STATUSES),
                } if cp else None,
                "settings": _runtime_settings(),
                "metrics": metrics,
                "preview": tools.get_preview_server_info(self.active_workspace),
                "ports": ports.port_registry.snapshot(),
                "pending_approvals": self.list_pending_approvals(),
                "protocol_state": bus_state,
            }


class WorkbenchHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], runtime: WorkbenchRuntime):
        self.runtime = runtime
        super().__init__(server_address, _make_handler(runtime))


def _make_handler(rt: WorkbenchRuntime):
    import tools
    from profiles import list_profiles
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args) -> None:
            log.debug("UI %s - " + fmt, self.address_string(), *args)

        def _send_json(self, data: dict, status: int = 200) -> None:
            raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def _send_html(self, html: str, status: int = 200) -> None:
            raw = html.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def _read_json_body(self) -> dict:
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length <= 0:
                return {}
            raw = self.rfile.read(length).decode("utf-8", errors="replace")
            if not raw.strip():
                return {}
            return json.loads(raw)

        def _handle_sse(self) -> None:
            try:
                cursor = max(0, int(self.headers.get("Last-Event-ID", "0")))
            except ValueError:
                cursor = 0
            history, q = rt.subscribe(cursor)
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            def send(events):
                nonlocal cursor
                for ev in events:
                    chunk = f"id: {ev['seq']}\ndata: {json.dumps(ev, ensure_ascii=False)}\n\n".encode("utf-8")
                    self.wfile.write(chunk)
                    cursor = ev["seq"]
                self.wfile.flush()
            try:
                send(history)
                while True:
                    try:
                        q.get(timeout=15.0)
                        send(rt.events_after(cursor))
                    except queue.Empty:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass
            finally:
                rt.unsubscribe(q)

        def _trusted(self, post=False):
            hosts = {f"{host}:{self.server.server_port}" for host in ("127.0.0.1", "localhost")}
            host = self.headers.get("Host")
            origin = self.headers.get("Origin")
            if (host not in hosts or (origin and origin != f"http://{host}")
                    or self.headers.get("Sec-Fetch-Site") == "cross-site"
                    or (post and self.headers.get_content_type() != "application/json")):
                self.close_connection = True
                self._send_json({"error": "Local same-origin JSON requests only"}, 403)
                return False
            return True

        def do_GET(self) -> None:
            if not self._trusted():
                return
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            try:
                if path == "/":
                    if UI_HTML_PATH.exists():
                        self._send_html(UI_HTML_PATH.read_text(encoding="utf-8"))
                    else:
                        self._send_html("<h1>Harness v2 Workbench</h1><p>ui/index.html missing</p>", 500)
                elif path == "/api/events":
                    self._handle_sse()
                elif path == "/api/status":
                    self._send_json(rt.status())
                elif path == "/api/profiles":
                    self._send_json({"profiles": list_profiles()})
                elif path == "/api/workspaces":
                    self._send_json({"workspaces": rt.list_workspaces(), "active": str(rt.active_workspace)})
                elif path == "/api/files":
                    self._send_json({"workspace": str(rt.active_workspace), "files": rt.list_files()})
                elif path == "/api/file":
                    rel = (qs.get("path") or [""])[0]
                    if not rel:
                        self._send_json({"error": "Missing query param: path"}, 400)
                        return
                    try:
                        self._send_json(rt.read_file(rel))
                    except Exception as exc:
                        self._send_json({"error": str(exc)}, 404)
                elif path == "/api/git/diff":
                    self._send_json(rt.git_diff())
                elif path == "/api/state":
                    ws = rt.active_workspace.resolve()
                    bus = MessageBus(ws)
                    cp = RunCheckpoint(ws).load()
                    self._send_json({
                        "state": bus._read_state() if (ws / ".harness" / "state.json").exists() else {},
                        "checkpoint": cp,
                        "events": bus.read_events()[-50:],
                    })
                elif path == "/api/memory":
                    store = MemoryStore(rt.active_workspace, user_store_path=rt.user_memory_path)
                    all_mem = store.list_all(include_proposed=True)
                    self._send_json({
                        scope: [asdict(e) for e in entries]
                        for scope, entries in all_mem.items()
                    })
                elif path == "/api/preview/status":
                    self._send_json({
                        "preview": tools.get_preview_server_info(rt.active_workspace),
                        "ports": ports.port_registry.snapshot(),
                    })
                else:
                    self._send_json({"error": f"Not found: {path}"}, 404)
            except Exception as exc:
                self._send_json({"error": f"{type(exc).__name__}: {exc}"}, 500)

        def do_POST(self) -> None:
            if not self._trusted(post=True):
                return
            parsed = urlparse(self.path)
            path = parsed.path

            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json({"error": f"Invalid JSON body: {exc}"}, 400)
                return

            try:
                if path == "/api/workspaces/select":
                    ws = rt.select_workspace(path=body.get("path"), create_name=body.get("create_name"))
                    self._send_json({"workspace": str(ws), "workspaces": rt.list_workspaces()})
                elif path == "/api/file":
                    rel = str(body.get("path") or "")
                    content = body.get("content")
                    if not rel or content is None:
                        self._send_json({"error": "Require path and content"}, 400)
                        return
                    self._send_json(rt.write_file(rel, str(content)))
                elif path == "/api/memory/set":
                    key = str(body.get("key") or "").strip()
                    value = str(body.get("value") or "").strip()
                    scope = str(body.get("scope") or "repo").strip()
                    if not key or not value or scope not in ("user", "repo", "episodic"):
                        self._send_json({"error": "Invalid key, value, or scope"}, 400)
                        return
                    store = MemoryStore(rt.active_workspace, user_store_path=rt.user_memory_path)
                    entry = store.set_entry(key, value, scope=scope, status="active", source="ui")  # type: ignore[arg-type]
                    rt.emit("memory.updated", {"scope": scope, "key": key})
                    self._send_json({"entry": asdict(entry)})
                elif path == "/api/memory/approve":
                    store = MemoryStore(rt.active_workspace, user_store_path=rt.user_memory_path)
                    if body.get("key") and body.get("scope"):
                        ok = store.approve(str(body["key"]), scope=str(body["scope"]))  # type: ignore[arg-type]
                        count = 1 if ok else 0
                    else:
                        count = store.approve_all_proposed()
                    rt.emit("memory.updated", {"approved": count})
                    self._send_json({"approved": count})
                elif path == "/api/runs/start":
                    meta = rt.start_run(body, continue_run=False)
                    self._send_json({"started": True, "run": meta})
                elif path == "/api/runs/continue":
                    meta = rt.start_run(body, continue_run=True)
                    self._send_json({"started": True, "run": meta})
                elif path == "/api/runs/steer":
                    ok = rt.steer(str(body.get("message") or ""))
                    if not ok:
                        self._send_json({"error": "No active run or empty steer message"}, 400)
                        return
                    self._send_json({"queued": True})
                elif path == "/api/runs/stop":
                    self._send_json({"stopping": rt.stop_run()})
                elif path.startswith("/api/approvals/"):
                    approval_id = path.split("/api/approvals/", 1)[1].strip("/")
                    ok = rt.resolve_approval(approval_id, bool(body.get("approved", False)))
                    if not ok:
                        self._send_json({"error": "Approval request not found or expired"}, 404)
                        return
                    self._send_json({"resolved": True, "id": approval_id})
                elif path == "/api/preview/start":
                    cmd = body.get("command") or None
                    pref = int(body["port"]) if body.get("port") else None
                    info = rt.start_preview(command=cmd, preferred_port=pref)
                    self._send_json({"preview": info, "ports": ports.port_registry.snapshot()})
                elif path == "/api/preview/stop":
                    info = rt.stop_preview()
                    self._send_json({"preview": info, "ports": ports.port_registry.snapshot()})
                else:
                    self._send_json({"error": f"Not found: {path}"}, 404)
            except (ValueError, RuntimeError, FileNotFoundError) as exc:
                self._send_json({"error": str(exc)}, 400)
            except Exception as exc:
                self._send_json({"error": f"{type(exc).__name__}: {exc}"}, 500)

    return Handler


def create_server(runtime: WorkbenchRuntime | None = None, *, port: int | None = None) -> WorkbenchHTTPServer:
    rt = runtime or WorkbenchRuntime(ui_port=port)
    bind_port = int(port if port is not None else rt.ui_port)
    httpd = WorkbenchHTTPServer((ports.LOOPBACK_HOST, bind_port), rt)
    # Sync actual port when tests pass port=0
    actual_port = httpd.server_address[1]
    rt.ui_port = actual_port
    config.HARNESS_UI_PORT = actual_port
    ports.port_registry.reserve_port(actual_port)
    return httpd


def run_server(port: int | None = None, workspace: str | None = None) -> None:
    ui_port = int(port if port is not None else config.HARNESS_UI_PORT)
    if ports.is_port_in_use(ui_port, ports.LOOPBACK_HOST):
        raise RuntimeError(
            f"Fixed Harness UI port {ports.LOOPBACK_HOST}:{ui_port} is already in use. "
            f"Stop the existing process or pass --port <port>."
        )

    runtime = WorkbenchRuntime(workspace_root=workspace or config.WORKSPACE, ui_port=ui_port)
    httpd = create_server(runtime, port=ui_port)
    print(
        f"\n  Harness v2 Interactive Workbench (Cursor/Copilot Mode)\n"
        f"  Fixed UI URL     : http://{ports.LOOPBACK_HOST}:{ui_port}\n"
        f"  App Preview Host : {ports.LOOPBACK_HOST} (auto-allocated free ports, never {ui_port})\n"
        f"  Workspace Root   : {runtime.workspace_root}\n",
        flush=True,
    )
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Harness v2 Workbench...", flush=True)
    finally:
        httpd.server_close()
        import tools
        tools.stop_dev_server(runtime.active_workspace)


def main() -> None:
    p = argparse.ArgumentParser(description="Harness v2 Interactive Workbench Server")
    p.add_argument("--port", type=int, default=config.HARNESS_UI_PORT, help=f"Fixed loopback port (default {config.HARNESS_UI_PORT})")
    p.add_argument("--workspace", default=None, help="Root workspace directory")
    args = p.parse_args()
    run_server(port=args.port, workspace=args.workspace)


if __name__ == "__main__":
    main()
