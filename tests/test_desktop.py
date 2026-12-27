import json
import tempfile
import unittest
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread
from unittest.mock import patch
import httpx
from openai import OpenAI
import connections
from desk import Desktop,plan_for
from server import WorkbenchHTTPServer
from validation import check_source
from experiments.live import verify, CASES
from router import route_task
from context import _encoded_size, count_tokens


class DesktopTest(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.rt=Desktop(Path(tmp.name))
        self.ws=self.rt.active_workspace

    def test_offline_and_editor(self):
        rev=self.rt.handle("save",dict(path="a.txt",text="你好"))
        self.assertEqual(self.rt.offline("/read a.txt"),"你好")
        self.assertIn("a.txt",self.rt.offline("/find 你好"))
        with self.assertRaises(ValueError):
            self.rt.handle("save",dict(path="a.txt",text="oops"))
        with self.assertRaises(ValueError):
            self.rt.handle("save",dict(path="../b",text="oops"))
        self.assertEqual(rev,self.rt.handle("read",dict(path="a.txt"))["mtime"])

    def test_preview_during_task(self):
        (self.ws / 'note.md').write_bytes(b'hello')
        (self.ws / 'large.txt').write_bytes(b'x' * 512001)
        (self.ws / 'binary.txt').write_bytes(b'text\x00')
        self.rt._running = True
        self.assertEqual(self.rt.handle("read", {"path": "note.md"})["text"], "hello")
        for name in ("../note.md", "large.txt", "binary.txt"):
            with self.assertRaises(ValueError):
                self.rt.handle("read", {"path": name})
        with self.assertRaises(ValueError):
            self.rt.handle("save", {"path": "new.txt", "text": "blocked"})

    def test_scope_end_to_end(self):
        with patch("desk.send"), patch("connections.run_cli",return_value="stub") as invoke:
            for mode,read,full in [("readonly",True,False),("default",False,False),("full",False,True)]:
                self.rt.launch(dict(provider="codex",prompt="Implement a small website",permission=mode))
                self.rt._run_thread.join(5)
                self.assertFalse(self.rt._running)
                self.assertEqual(invoke.call_args.args[3], read)
                self.assertEqual(invoke.call_args.kwargs["full_access"], full)
            self.rt.launch(dict(provider="codex",prompt="只读审查项目，不要修改代码",permission="full"))
            self.rt._run_thread.join(5)
            self.assertTrue(invoke.call_args.args[3])
            self.assertFalse(invoke.call_args.kwargs["full_access"])
            self.assertEqual(invoke.call_count,4)
        for kind in ("api","agy","router","local"):
            with self.assertRaises(ValueError):
                self.rt.launch(dict(provider=kind,prompt="x",permission="full"))
        with self.assertRaises(ValueError):
            plan_for(dict(provider="codex",prompt="x",permission="unknown"))
        with self.assertRaises(ValueError):
            data=dict(provider="offline",prompt="/run echo nope",permission="readonly")
            self.rt.execute(data,plan_for(data))

    def test_verify_command_requires_permission_and_recognized_tests(self):
        data=dict(provider="offline", prompt="/verify node --test", permission="readonly")
        with patch.object(self.rt,"request_approval",return_value=False) as ask, patch("tools._run_command") as run:
            with self.assertRaises(ValueError):
                self.rt.execute(data,plan_for(data))
            ask.assert_not_called()
            data["permission"]="default"
            with self.assertRaises(ValueError):
                self.rt.execute(data,plan_for(data))
            run.assert_not_called()
            ask.return_value=True
            for output,status in [
                ("ok","completed_needs_human"),
                ("# tests 2\n# suites 0\n# pass 0\n# fail 0","completed_needs_human"),
                ("# tests 2\n# suites 0\n# pass 2\n# fail 0","completed_passed"),
                ("# tests 2\n# suites 0\n# pass 1\n# fail 1","completed_failed_acceptance")
            ]:
                run.return_value=(0,output,False)
                with patch("desk.send"):
                    self.assertEqual(self.rt.execute(data,plan_for(data)),status)
            self.assertEqual(ask.call_count,5)

    def test_cli_modes(self):
        with patch("connections.locate",return_value=("codex.exe","codex")):
            self.assertIn("read-only",connections.command("codex",True))
            self.assertIn("workspace-write",connections.command("codex",False))
            self.assertIn("danger-full-access",connections.command("codex",False,full_access=True))
            self.assertIn("read-only",connections.command("codex",True,full_access=True))
        with patch("connections.locate",return_value=("pi.cmd","pi")):
            self.assertIn("github-copilot",connections.command("github",True))
            self.assertNotIn("write",connections.command("github",True)[-3])

    def test_endpoint_isolation(self):
        for url in ("http://example.org/v1","https://remote.example/v1","http://localhost@remote.example/"):
            with self.assertRaises(ValueError):
                connections.endpoint(dict(provider="local",url=url,model="m"))
        client,_=connections.endpoint(dict(provider="local",url="http://127.0.0.1:1234/v1",model="m"))
        self.addCleanup(client.close)
        self.assertEqual(client.api_key,"local")

    def test_desktop_runtime(self):
        requests=[]
        def handler(request):
            requests.append(json.loads(request.content))
            delta={"content":"ok"}
            if len(requests)==1:
                delta={"tool_calls":[{"id":"c1","index":0,"type":"function","function":{
                    "name":"write_file","arguments":json.dumps({"path":"blocked.json","content":"{}"})}}]}
            frame={"id":"test","choices":[{"index":0,"delta":delta,"finish_reason":"tool_calls" if len(requests)==1 else "stop"}]}
            return httpx.Response(200,headers={"content-type":"text/event-stream"},text="data: "+json.dumps(frame)+"\n\ndata: [DONE]\n\n")
        client=OpenAI(api_key="secret-test-key",http_client=httpx.Client(transport=httpx.MockTransport(handler)))
        data=dict(provider="api",prompt="Build a timer",mode="fast")
        with (patch("connections.endpoint",return_value=(client,"desktop-model")),
              patch.object(self.rt,"emit"),patch.object(self.rt,"request_approval",return_value=False) as gate):
            self.assertEqual(self.rt.execute(data,plan_for(data)),"completed_unverified")
        gate.assert_called_once()
        self.assertFalse((self.ws/"blocked.json").exists())
        self.assertFalse((self.ws/".git").exists())
        self.assertIn("declined",requests[-1]["messages"][-1]["content"])
        self.assertEqual(requests[-1]["model"],"desktop-model")
        self.assertNotIn("secret-test-key",(self.ws/".harness/run.json").read_text(encoding="utf8"))

    def test_json_sql_validation(self):
        p=self.ws/"test.json"
        p.write_text("{")
        self.assertIn("[error]",check_source(p))
        p=self.ws/"test.sql"
        (self.ws/"schema.sql").write_text("CREATE TABLE t(id int);")
        p.write_text("SELECT bad FROM t")
        self.assertIn("[error]",check_source(p))
        p.write_text("SELECT id FROM t")
        self.assertIn("Syntax checked",check_source(p))
        p.write_text("SELECT * FROM missing")
        self.assertIn("[error]",check_source(p,"create table t(id int)"))
        for _,_,gold in CASES:
            self.assertTrue(verify(gold,gold))
            self.assertFalse(verify("select -1",gold))

    def test_origin(self):
        with WorkbenchHTTPServer(("127.0.0.1",0),self.rt) as server:
            t=Thread(target=server.serve_forever,daemon=True)
            t.start()
            try:
                conn=HTTPConnection("127.0.0.1",server.server_port,timeout=5)
                conn.request("POST","/api/file",b"{}",{"Origin":"http://localhost:1234","Content-Type":"application/json"})
                self.assertEqual(conn.getresponse().status,403)
                conn.close()
            finally:
                server.shutdown()
                t.join(3)

    def test_safety_priority(self):
        for text in ("只做审查，禁止写入，检查数据库迁移","Do not make changes, review the fix","no edits please"):
            self.assertEqual(route_task(text).intent,"inspect")
        self.assertEqual(plan_for(dict(prompt="fix login",readonly=True)).intent,"inspect")

    def test_token_memo(self):
        _encoded_size.cache_clear()
        msg={"content":"hello"}
        old=count_tokens([msg])
        self.assertEqual(count_tokens([msg]),old)
        self.assertEqual(_encoded_size.cache_info().hits,1)
        msg["content"]+=" world"
        self.assertGreater(count_tokens([msg]),old)
