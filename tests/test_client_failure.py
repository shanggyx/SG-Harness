import io
import json
import unittest
from unittest.mock import Mock, patch

import connections
from activity import ClientEvents
from client_failure import ExecutionFailure, api_failure, classify


class ClientFailureTests(unittest.TestCase):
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
