"""
Tests for Harness v2 Interactive Workbench UI (fixed loopback port, zero-dependency
stdlib server) and isolated loopback port allocation for generated interactive web apps.
"""
from __future__ import annotations

import json
import socket
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import config
import ports
import tools
from server import WorkbenchRuntime, create_server
from tests.test_harness_v2 import _FakeResponse, _FakeToolCall, _ScriptedClient


class _HTTPHelper:
    def __init__(self, base_url: str):
        self.base_url = base_url.rstrip("/")

    def get(self, path: str, params: dict | None = None) -> tuple[int, str]:
        url = self.base_url + path
        if params:
            url += "?" + urllib.parse.urlencode(params)
        with urllib.request.urlopen(url, timeout=5) as resp:
            return resp.status, resp.read().decode("utf-8")

    def get_json(self, path: str, params: dict | None = None) -> tuple[int, dict]:
        code, body = self.get(path, params=params)
        return code, json.loads(body)

    def post_json(self, path: str, payload: dict | None = None) -> tuple[int, dict]:
        raw = json.dumps(payload or {}).encode("utf-8")
        req = urllib.request.Request(
            self.base_url + path,
            data=raw,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))


class TestWorkbenchAndPorts(unittest.TestCase):
    def setUp(self):
        self._orig_ws = config.WORKSPACE
        self._orig_ui_port = config.HARNESS_UI_PORT
        self._tmp = tempfile.TemporaryDirectory()
        self.ws = Path(self._tmp.name) / "ws"
        self.ws.mkdir(parents=True, exist_ok=True)
        self.user_mem = Path(self._tmp.name) / "user_prefs.json"
        config.WORKSPACE = str(self.ws)
        config.HARNESS_UI_PORT = 8787
        ports.port_registry.reserve_port(8787)

    def tearDown(self):
        tools.stop_dev_server()
        tools.set_approval_handler(None)
        config.WORKSPACE = self._orig_ws
        config.HARNESS_UI_PORT = self._orig_ui_port
        self._tmp.cleanup()

    def _start_test_server(self, runtime: WorkbenchRuntime):
        httpd = create_server(runtime, port=0)
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        ui_port = httpd.server_address[1]
        return httpd, t, ui_port, _HTTPHelper(f"http://127.0.0.1:{ui_port}")

    # ------------------------------------------------------------------
    # 1. PortRegistry skips fixed UI port AND real OS-occupied ports
    # ------------------------------------------------------------------
    def test_port_allocator_skips_reserved_ui_port_and_occupied_ports(self):
        blocker = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        blocker.bind(("127.0.0.1", 0))
        blocker.listen(1)
        busy_port = blocker.getsockname()[1]

        try:
            self.assertTrue(ports.is_port_in_use(busy_port, "127.0.0.1"))
            reg = ports.PortRegistry(reserved_ports={8787}, range_start=busy_port, range_end=busy_port + 20)

            p1 = reg.allocate_port(owner="app1", preferred=8787)
            self.assertNotEqual(p1, 8787)
            self.assertNotEqual(p1, busy_port)
            self.assertFalse(ports.is_port_in_use(p1, "127.0.0.1"))

            p2 = reg.allocate_port(owner="app2", preferred=busy_port)
            self.assertNotEqual(p2, busy_port)
            self.assertNotEqual(p2, p1)
            self.assertNotEqual(p2, 8787)

            reg.release_port(p1)
            reg.release_port(p2)
        finally:
            blocker.close()

        self.assertEqual(
            ports.normalize_loopback_url("http://0.0.0.0:8787/index.html", port=5201),
            "http://127.0.0.1:5201/index.html",
        )
        rewritten = ports.rewrite_dev_command("vite --host 0.0.0.0 --port 8787", 8787, 5201)
        self.assertIn("127.0.0.1", rewritten)
        self.assertIn("5201", rewritten)
        self.assertNotIn("0.0.0.0", rewritten)
        self.assertNotIn("8787", rewritten)

    # ------------------------------------------------------------------
    # 2. Preview server automatically avoids UI port & serves over 127.0.0.1
    # ------------------------------------------------------------------
    def test_preview_server_avoids_ui_port_and_serves_loopback_page(self):
        (self.ws / "index.html").write_text(
            "<!doctype html><html><body><h1>Hello Loopback Preview</h1></body></html>",
            encoding="utf-8",
        )

        raw = tools.start_preview_server(preferred_port=8787, startup_wait=6)
        data = json.loads(raw)
        self.assertEqual(data["status"], "running")
        self.assertEqual(data["host"], "127.0.0.1")
        self.assertNotEqual(data["port"], 8787)
        self.assertTrue(data["url"].startswith("http://127.0.0.1:"))

        with urllib.request.urlopen(data["url"], timeout=5) as resp:
            body = resp.read().decode("utf-8")
            self.assertEqual(resp.status, 200)
            self.assertIn("Hello Loopback Preview", body)

        stopped = tools.stop_dev_server()
        self.assertIn("stopped", stopped.lower())
        self.assertFalse(tools.get_preview_server_info()["running"])
        # A stopped shell is insufficient on Windows if its interpreter survives.
        self.assertFalse(ports.is_port_in_use(data["port"], ports.LOOPBACK_HOST))
        log = self.ws / "_dev_server.log"
        log.rename(self.ws / "preview-finished.log")

    # ------------------------------------------------------------------
    # 3. Full Workbench UI HTTP API: status, files, memory, run, auto-preview
    # ------------------------------------------------------------------
    def test_workbench_ui_end_to_end_run_and_isolated_preview(self):
        client = _ScriptedClient([
            _FakeResponse(
                content="Building an interactive counter page.",
                tool_calls=[
                    _FakeToolCall("c1", "write_file", {
                        "path": "index.html",
                        "content": "<!doctype html><html><body><button id='btn'>Count: 0</button></body></html>",
                    }),
                ],
                finish_reason="tool_calls",
            ),
            _FakeResponse(content="Interactive page ready.", tool_calls=[], finish_reason="stop"),
        ])
        runtime = WorkbenchRuntime(
            workspace_root=self.ws,
            user_memory_path=self.user_mem,
            client=client,
        )
        httpd, _t, ui_port, http = self._start_test_server(runtime)
        try:
            code, html = http.get("/")
            self.assertEqual(code, 200)
            self.assertIn("Harness v2 Workbench", html)

            code, st = http.get_json("/api/status")
            self.assertEqual(code, 200)
            self.assertEqual(st["ui"]["host"], "127.0.0.1")
            self.assertEqual(st["ui"]["port"], ui_port)
            self.assertIn(ui_port, st["ports"]["reserved_ports"])

            code, _ = http.post_json("/api/memory/set", {"scope": "repo", "key": "style", "value": "dark-mode"})
            self.assertEqual(code, 200)
            _, mem_all = http.get_json("/api/memory")
            self.assertEqual(mem_all["repo"][0]["key"], "style")

            code, _ = http.post_json("/api/runs/start", {
                "prompt": "Build an interactive counter page",
                "mode": "fast",
                "auto_preview": True,
            })
            self.assertEqual(code, 200)

            deadline = time.time() + 15.0
            while time.time() < deadline:
                _, st = http.get_json("/api/status")
                if not st["running"]:
                    break
                time.sleep(0.15)

            _, st = http.get_json("/api/status")
            self.assertFalse(st["running"])

            _, files_res = http.get_json("/api/files")
            self.assertTrue(any(f["path"] == "index.html" for f in files_res["files"]))
            _, file_res = http.get_json("/api/file", params={"path": "index.html"})
            self.assertIn("Count: 0", file_res["content"])

            code, _ = http.post_json("/api/file", {"path": "notes.txt", "content": "user edit"})
            self.assertEqual(code, 200)
            self.assertEqual((self.ws / "notes.txt").read_text(encoding="utf-8"), "user edit")

            preview = st["preview"]
            self.assertTrue(preview["running"])
            self.assertEqual(preview["host"], "127.0.0.1")
            self.assertNotEqual(preview["port"], ui_port)

            with urllib.request.urlopen(preview["url"], timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                self.assertIn("Count: 0", resp.read().decode("utf-8"))

            _, stop_res = http.post_json("/api/preview/stop")
            self.assertFalse(stop_res["preview"]["running"])
        finally:
            httpd.shutdown()
            httpd.server_close()

    # ------------------------------------------------------------------
    # 4. Human-in-the-loop Safety Gate approval over real HTTP
    # ------------------------------------------------------------------
    def test_workbench_safety_approval_gate(self):
        runtime = WorkbenchRuntime(workspace_root=self.ws, user_memory_path=self.user_mem)
        httpd, _t, _ui_port, http = self._start_test_server(runtime)
        result = {}

        def _ask():
            result["approved"] = runtime.request_approval("rm -rf /tmp/demo", "dangerous command", timeout=5.0)

        t = threading.Thread(target=_ask)
        t.start()
        try:
            deadline = time.time() + 3.0
            approval_id = None
            while time.time() < deadline:
                _, st = http.get_json("/api/status")
                pending = st["pending_approvals"]
                if pending:
                    approval_id = pending[0]["id"]
                    break
                time.sleep(0.05)

            self.assertIsNotNone(approval_id)
            code, _ = http.post_json(f"/api/approvals/{approval_id}", {"approved": True})
            self.assertEqual(code, 200)
        finally:
            t.join(timeout=5.0)
            httpd.shutdown()
            httpd.server_close()

        self.assertTrue(result.get("approved"))


if __name__ == "__main__":
    unittest.main()
