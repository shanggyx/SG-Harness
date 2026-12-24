"""Multiplex independent desktop runs, with FIFO write leases for overlapping roots."""
from collections import deque
from copy import copy
from pathlib import Path
from queue import Queue
import re
import threading

from control import Board


class SessionHub:
    def __init__(self, desk, send, clean_error, chat_only):
        self.desk, self.send = desk, send
        self.clean_error, self.chat_only = clean_error, chat_only
        self.active = {}
        self.waiting = {}
        self.boards = {desk.active_workspace: desk.board}
        self.lock = threading.RLock()
        self.closed = False
        desk.board_for = self.board
        desk.project_busy = self.busy

    def board(self, path):
        if path not in self.boards:
            self.boards[path] = Board(self.desk.home, path)
        return self.boards[path]

    @staticmethod
    def overlap(a, b):
        return a == b or a in b.parents or b in a.parents or a.samefile(b)

    def busy(self, path, shared=False):
        return any(self.overlap(path, d.active_workspace) and not (shared and d.shared)
                   for d in self.active.values())

    def child(self, path, sid, data):
        # Only the account pool and per-project board are shared with the UI.
        child = copy(self.desk)
        child.active_workspace = path
        child.board = self.board(path)
        child._lock = threading.RLock()
        child._stop_event = threading.Event()
        child._steer_queue = Queue()
        child._approvals, child._edits = {}, {}
        child._events, child._subscribers = deque(maxlen=500), []
        child.ticket = None
        if data.get("ticket"):
            child.ticket, self.desk.ticket = self.desk.ticket, None
        child.session_id = sid
        child.completed = self.completed
        prompt = data.get("prompt", "").strip()
        provider = data.get("provider")
        # Only share a lease for a tool-free chat or an enforced read-only CLI.
        chat = self.chat_only(prompt)
        child.shared = bool(
            not (data.get("resume") or data.get("goalRun") or data.get("ticket") or prompt.startswith("/"))
            and ((provider in ("api", "local", "configured") and chat)
                 or (provider == "router" and data.get("autoDispatch") is True and chat)
                 or (provider == "codex" and (data.get("permission") == "readonly" or chat)))
        )
        return child

    def completed(self, sid, result):
        with self.lock:
            child = self.active.pop(sid, None)
            # Archive before granting the next lease, while this checkpoint still belongs to us.
            if result.get("preempted") and getattr(child, "interrupt", False):
                try:
                    child.handle("archive", {"preempted": result["preempted"]})
                    result.pop("preempted")
                except Exception:
                    result["error"] = "未能归档检查点，已保留待处理"
            self.send(sessionId=sid, event='done', data=result)
            self.drain()

    def drain(self):
        earlier = []
        for sid, (child, data, identity) in list(self.waiting.items()):
            if self.closed or len(self.active) >= 4:
                break
            ws = child.active_workspace
            try:
                st = ws.stat()
                if identity != f'{st.st_dev}:{st.st_ino}':
                    raise ValueError('项目目录已变化，请重新打开')
                if self.busy(ws, child.shared) or any(self.overlap(ws, p) for p in earlier):
                    earlier.append(ws)
                    continue
                self.waiting.pop(sid)
                self.active[sid] = child
                self.send(sessionId=sid, event='session.started', data={})
                child.launch(data)
            except Exception as exc:
                self.waiting.pop(sid, None)
                self.active.pop(sid, None)
                self.send(sessionId=sid, event='done', data=dict(status='error', error=self.clean_error(exc, data.get('key'))))

    def handle(self, op, data):
        with self.lock:
            sid = data.pop('sessionId', None)
            if op in ('start', 'stop', 'steer', 'approve'):
                if not isinstance(sid, str) or not re.fullmatch(r'[a-f0-9-]{36}', sid):
                    raise ValueError('缺少有效会话 ID')
                if op != 'start':
                    if op == 'stop' and sid in self.waiting:
                        self.waiting.pop(sid)
                        self.send(sessionId=sid, event='done', data=dict(status='paused', error='已取消等待'))
                        self.drain()
                        return True
                    if sid not in self.active:
                        return False
                    if op == "stop" and data.get("interrupt") is True:
                        self.active[sid].interrupt = True
                    return self.active[sid].handle(op, data)
                if sid in self.active or sid in self.waiting:
                    raise ValueError('此会话正在运行')
                if len(self.waiting) >= 16:
                    raise ValueError('等待任务过多')
                ws = Path(data.pop('workspace')).resolve(strict=True)
                if not ws.is_dir() or (data.get('ticket') and ws != self.desk.active_workspace):
                    raise ValueError('项目已变化')
                identity = data.pop('projectKey')
                child = self.child(ws, sid, data)
                self.waiting[sid] = (child, data, identity)
                self.drain()
                if sid in self.waiting:
                    self.send(sessionId=sid, event='session.waiting', data={'reason': '等待项目释放' if self.busy(ws, child.shared) else '等待并发空位'})
                return True
            if op in ('preview','endPreview','save','createEntry','archive','goal') and self.busy(self.desk.active_workspace):
                raise ValueError('此项目正在执行任务，请等待后再操作')
            if op == 'account' and (self.active or self.waiting):
                raise ValueError('请在任务结束后修改路由账号')
            return self.desk.handle(op, data)

    def close(self):
        with self.lock:
            self.closed = True
            self.waiting.clear()
            for child in self.active.values():
                child.stop_run()
