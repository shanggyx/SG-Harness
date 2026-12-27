import hashlib
import sys
import threading
import tempfile
import io
import json
import unittest
from unittest.mock import Mock, patch

import connections
from activity import ClientEvents
from client_failure import ExecutionFailure, api_failure, classify


class ClientFailureTests(unittest.TestCase):
    def test_local_reference_fallback(self):
        from intent import recognize_intent, local_reference_request
        from routerlab.routing import route
        for text in ("能不能去掉 OBS 的这个logo配置，我不想每次打开都要显示 logo 不存在",
                     "移除播放器的字幕引用", "怎么处理剪辑软件素材失联", "清空壁纸路径"):
            self.assertEqual(recognize_intent(text).category, "inspect")
        self.assertFalse(local_reference_request("实现一个批量替换图片引用的脚本"))
        self.assertFalse(local_reference_request("重构程序，删除无效路径"))
        self.assertFalse(any(r["label"]=="组合约束" for r in route("能不能帮忙",3)["reasons"]))
        self.assertTrue(any(r["label"]=="组合约束" for r in route("不能写入文件",3)["reasons"]))

    def test_prefer_native(self):
        with patch("connections.os.name", "nt"), patch("connections.shutil.which", side_effect=lambda x: {
                "codex.exe": "native.exe", "codex": "wrapper.cmd"}.get(x)):
            self.assertEqual(connections.locate("codex"), ("native.exe", "codex"))

    def test_large_duplex_pipe(self):
        prompt = "保留完整上下文\n带空格、引号'&以及中文。\n" * 30000
        fake = """import sys,hashlib,json
for i in range(2048):
    print(json.dumps({'type':'padding','data':'a'*128}))
sys.stdout.flush()
value=hashlib.sha256(sys.stdin.buffer.read()).hexdigest()
print(json.dumps({'type':'item.completed','item':{'type':'agent_message','text':value}}))
"""
        with tempfile.TemporaryDirectory() as ws, patch('connections.command', return_value=[sys.executable,'-c',fake]):
            text = connections.run_cli('codex',prompt,ws,True,threading.Event(),lambda *_:None,timeout=20)
            self.assertEqual(text,hashlib.sha256(prompt.encode()).hexdigest())

    def test_early_cli_exit(self):
        fake = "import sys;sys.stderr.write('No prompt provided via stdin secret_marker');sys.exit(1)"
        with tempfile.TemporaryDirectory() as ws, patch('connections.command', return_value=[sys.executable,'-c',fake]):
            with self.assertRaises(ExecutionFailure) as caught:
                connections.run_cli('codex','任务',ws,False,threading.Event(),lambda *_:None,timeout=12)
            diagnostic = caught.exception.diagnostic
            self.assertEqual(diagnostic['code'],'stdin')
            self.assertEqual(diagnostic['facts']['输入字节'],6)
            self.assertEqual(diagnostic['facts']['尝试次数'],1)
            self.assertEqual(diagnostic['facts']['客户端错误摘要'],'No prompt provided via stdin')
            self.assertNotIn('secret_marker',str(diagnostic))

    def test_denied_despite_success(self):
        calls = []
        client = ClientEvents("agy", lambda *args: calls.append(args))
        client.accept(json.dumps(dict(event="step_update", step_update=dict(
            state="ERROR", step_index=2, step_type="tool", tool_name="run_command",
            tool_info=dict(parameters="private_marker", error="private_marker")))))
        client.accept(json.dumps(dict(event="result", result=dict(
            status="SUCCESS", response="", denied_actions=[{"command":"private_marker"}],
            usage=dict(input_tokens=12500, output_tokens=275, thinking_tokens=187)))))
        with self.assertRaises(ExecutionFailure) as caught:
            connections.agy_result(client.last, client.emit, client.trace)
        failure = caught.exception
        self.assertFalse(failure.retry)
        self.assertEqual(failure.diagnostic["code"], "denied")
        facts = failure.diagnostic["facts"]
        self.assertEqual(facts["失败工具"], "run_command")
        self.assertEqual(facts["result.status"], "SUCCESS")
        self.assertEqual(facts["denied_actions"], 1)
        self.assertEqual(facts["thinking_tokens"], 187)
        self.assertNotIn("private_marker", str((calls, failure.diagnostic)))

    def test_tool_failures_and_forced_stop(self):
        events = ClientEvents("agy", lambda *_:None)
        for i in range(6):
            step = dict(step_index=i, step_type="tool", tool_name="read_file", state="ERROR")
            for _ in range(2):
                events.accept(json.dumps(dict(event="step_update", step_update=step)))
        self.assertEqual(events.trace.tool_errors, 6)
        self.assertEqual(events.trace.failure("timeout", forced=True).diagnostic["code"], "timeout")
        step["state"] = "DONE"
        events.accept(json.dumps(dict(event="step_update", step_update=step)))
        self.assertEqual(events.trace.tool_errors, 0)

    def test_mixed_reads_dont_hide_denial(self):
        log = []
        client = ClientEvents("agy", lambda *args:log.append(args))
        errors = ["permission check failed for read_file: user denied permission"] * 3 + [None, "file does not exist"]
        for i, error in enumerate(errors, 2):
            step = dict(state="ERROR" if error else "DONE", step_index=i, step_type="tool",
                        tool_name="read_file", tool_info={"error":error, "parameters":{"path":f"demo/{i}.json"}})
            client.accept(json.dumps(dict(event="step_update",step_update=step)))
        self.assertTrue(client.trace.denied)
        self.assertEqual([x[1]["evidence"].get("problem") for x in log],
                         ["denied"]*3+[None,"missing_file"])
        client.accept(json.dumps(dict(event="result",result=dict(status="SUCCESS",response="",
            usage=dict(input_tokens=14101,output_tokens=1418,thinking_tokens=1222),denied_actions=[{}]))))
        with self.assertRaises(ExecutionFailure) as caught:
            connections.agy_result(client.last,client.emit,client.trace)
        d=caught.exception.diagnostic
        self.assertEqual(d["code"],"denied")
        self.assertFalse(caught.exception.retry)
        self.assertEqual([d["facts"][k] for k in ("工具拒绝访问","工具成功","文件不存在","首个拒绝步骤","denied_actions")],[3,1,1,2,1])
        self.assertNotIn("demo/",str(d))
        self.assertIn("结果判定",d["facts"])

    def test_standalone_refusal_latches(self):
        client=ClientEvents("agy",lambda *_:None)
        client.accept(json.dumps(dict(event="tool_result",name="read_file",error="permission check failed")))
        self.assertTrue(client.trace.denied)
        self.assertFalse(client.trace.failure("network").retry)

    def test_denied_even_with_body_is_not_handed_off(self):
        events=[]
        frame=dict(event="result",result=dict(status="SUCCESS",response="partial",denied_actions=[{}]))
        with self.assertRaises(ExecutionFailure) as caught:
            connections.agy_result(json.dumps(frame),lambda *args:events.append(args))
        self.assertEqual(caught.exception.diagnostic["code"],"denied")
        self.assertEqual(events[-1][1]["evidence"]["speech"],"partial")

    def test_live_denial_stops_client_without_retry(self):
        proc=Mock()
        proc.poll.return_value=None
        proc.returncode=1
        stop=Mock()
        stop.wait.return_value=False
        def pump(*args,**kwargs):
            if not kwargs.get("final"):
                live.events.accept(json.dumps(dict(event="step_update",step_update=dict(
                    step_index=1,step_type="tool",tool_name="read_file",state="ERROR",
                    tool_info={"error":"user denied permission for read_file"}))))
        def connect(stream,events):
            live.events=events
            return live
        live=Mock()
        live.pump.side_effect=pump
        with patch("connections.command",return_value=["agy"]),patch("connections.readonly_inventory",return_value=[]), \
             patch("tools.WorkspaceProcess",return_value=proc) as spawn,patch("activity.LiveOutput",side_effect=connect), \
             patch("tools._kill_tree") as kill,patch("tools._wait_after_kill"):
            with self.assertRaises(ExecutionFailure) as caught:
                connections.run_cli("agy","inspect",".",True,stop,lambda *_:None)
        kill.assert_called_once_with(proc)
        self.assertEqual(spawn.call_count,1)
        self.assertEqual(caught.exception.diagnostic["code"],"denied")

    def test_categories(self):
        for signal, expected in [("Eligibility check failed", "eligibility"), ("unexpected status 401", "login"), ("HTTP 403", "permission"),
                                 ("HTTP/1.1 429", "limit"), ("HTTP 503", "service"),
                                 ("insufficient_quota", "quota"), ("model_not_found", "model"),
                                 ("deadline exceeded", "timeout"), ("ECONNRESET", "network")]:
            self.assertEqual(classify(signal)[0], expected)
        self.assertEqual(api_failure(TimeoutError()).diagnostic["code"], "timeout")

    def run_client(self, outputs, readonly=True, cancel=False):
        def spawn(*args, **kwargs):
            proc = Mock()
            events, err, proc.returncode = outputs.pop(0)
            proc.stdout = io.BytesIO(b"".join(json.dumps(e).encode()+b"\n" for e in events))
            proc.poll.return_value = proc.returncode
            kwargs["stderr"].write(err)
            return proc

        stop = Mock()
        stop.wait.return_value = cancel
        self.calls = []
        with patch("connections.command", return_value=["codex"]), patch("tools.WorkspaceProcess", side_effect=spawn), \
             patch("execution_details.Snapshots"):
            return connections.run_cli("codex", "question", ".", readonly, stop,
                                       lambda *args:self.calls.append(args))

    def test_retry_only_before_work(self):
        offline = ([dict(type="turn.failed", error=dict(message="stream disconnected private_marker"))], b"", 1)
        ok = ([dict(type="item.completed", item=dict(type="agent_message", text="reply"))], b"", 0)
        self.assertEqual(self.run_client([offline, ok]), "reply")
        self.assertIn("自动重试", str(self.calls))
        self.assertNotIn("private_marker", str(self.calls))
        with self.assertRaises(ExecutionFailure) as caught:
            self.run_client([offline, offline])
        self.assertEqual(caught.exception.diagnostic["facts"]["尝试次数"], 2)
        with self.assertRaises(ExecutionFailure) as caught:
            self.run_client([offline], cancel=True)
        self.assertEqual(caught.exception.diagnostic["code"], "stopped")
        with self.assertRaises(ExecutionFailure):
            self.run_client([offline], readonly=False)
        with self.assertRaises(ExecutionFailure):
            self.run_client([([{"type":"item.started"}, *offline[0]], b"", 1)])

    def test_exit_and_stderr(self):
        for stderr, code in [(b"Authorization: Bearer private_marker\nHTTP 401", "login"),
                             (b"private_marker", "startup"),
                             (b"Windows sandbox setup failed", "sandbox"),
                             (b"not inside a trusted directory", "trust"),
                             (b"TOML parse error private_marker", "config"),
                             (b"os error 112", "storage")]:
            with self.assertRaises(ExecutionFailure) as caught:
                self.run_client([([], stderr, 1)])
            diag = caught.exception.diagnostic
            self.assertEqual(diag["code"], code)
            self.assertEqual(diag["facts"]["退出码"], 1)
            self.assertIn("首个事件前", diag["phase"])
            self.assertIn("自动重试", diag["facts"])
            if code == "storage":
                self.assertEqual(diag["facts"]["系统错误码"], 112)
            self.assertNotIn("private_marker", str(diag))
