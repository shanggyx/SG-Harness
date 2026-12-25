from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Thread
from unittest import TestCase
from unittest.mock import patch

from checkpoint import RunCheckpoint, RunPaused
import config
from context import batch_mask_observations, common_prefix_ratio, detect_anxiety
from harness import HarnessV3, compute_eval_verdict
from profiles import get_profile
from protocol import EvalReport
from rate_limiter import DualTokenBucket
from router import route_task
from server import WorkbenchRuntime, WorkbenchHTTPServer
from server import _make_handler
from test_harness_v2 import _FakeResponse, _FakeToolCall, _ScriptedClient
from tracing import inspect_trace
import tools


def called(*calls):
    return _FakeResponse(content=None, tool_calls=list(calls), finish_reason="tool_calls")


class V3RuntimeTests(TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.workspace = self.root / "app"
        self.prompt = "Build a small utility"

    def harness(self, client, mode="fast", **kwargs):
        plan = route_task(self.prompt, mode)
        return HarnessV3(get_profile(plan.profile_name), plan, self.workspace,
                         user_memory_path=self.root / "preferences.json", client=client, **kwargs)

    def test_steer_follows_all_pending_tool_messages(self):
        client = _ScriptedClient([_FakeResponse("Starting", [
            _FakeToolCall("a", "write_file", {"path": "a.txt", "content": "A"}),
            _FakeToolCall("b", "write_file", {"path": "b.txt", "content": "B"}),
        ], finish_reason="tool_calls"), _FakeResponse("done")])
        steers = []

        def receive(kind, payload):
            if kind == "agent.message":
                steers.append("Check spelling")
        harness = self.harness(client, poll_steer=lambda: [steers.pop(0)] if steers else [], on_event=receive)
        harness.run(self.prompt)
        messages = client.calls[1]["messages"]
        self.assertEqual([m["role"] for m in messages[-4:]], ["assistant", "tool", "tool", "user"])
        self.assertIn("Check spelling", messages[-1]["content"])

    def test_blocking_bug_and_failed_gate_cannot_be_overridden(self):
        report = EvalReport(1, {"quality": 9}, 9, True, blocking_bugs=["crash"])
        self.assertFalse(compute_eval_verdict(report, [{"passed": True}], 7))
        report.blocking_bugs.clear()
        self.assertFalse(compute_eval_verdict(report, [{"passed": False}], 7))
        self.assertFalse(compute_eval_verdict(report, [], 7))
        report.passed = False
        self.assertTrue(compute_eval_verdict(report, [{"passed": True}], 7))

    def test_missing_playwright_cannot_pass_dom_gate(self):
        with patch.object(tools, "HAS_PLAYWRIGHT", False):
            report = tools.quick_verify(url="http://127.0.0.1:5173", dom_selector="#result")
        self.assertIn("INCOMPLETE_VERIFICATION", report)
        self.assertNotIn("ALL_GATES_PASSED", report)

    def test_third_unapproved_contract_finishes_without_build(self):
        client = _ScriptedClient([_FakeResponse("plan"), *[_FakeResponse("no verdict") for _ in range(6)]])
        self.harness(client, mode="thorough").run(self.prompt)
        state = RunCheckpoint(self.workspace).load()
        self.assertEqual(state["status"], "completed_needs_human")
        self.assertNotIn("builder", state["metrics"]["agents"])

    def test_repeated_tool_error_pauses_after_fifth_call(self):
        client = _ScriptedClient([called(_FakeToolCall(str(i), "read_file", {"path": "missing.txt"})) for i in range(5)])
        with self.assertRaisesRegex(RunPaused, "five repeated tool errors"):
            self.harness(client).run(self.prompt)
        self.assertEqual(len(client.calls), 5)
        self.assertIn("Loop detected", client.calls[3]["messages"][-1]["content"])

    def test_delegation_spends_same_budget(self):
        client = _ScriptedClient([called(_FakeToolCall("deleg", "delegate_task", {"task": "look around"}))])
        with (patch.object(config, "MIN_COMPLETION_TOKENS", 64),
              patch.object(config, "SUMMARY_RESERVE_TOKENS", 0),
              patch("llm_gateway.context.count_tokens", return_value=50),
              patch("llm_gateway._schema_tokens", return_value=0)):
            with self.assertRaises(RunPaused):
                self.harness(client, settings={"MAX_TOTAL_TOKENS": 260}).run(self.prompt)
        state = RunCheckpoint(self.workspace).load()
        self.assertEqual(state["status"], "budget_paused")
        self.assertEqual(state["metrics"]["total_tokens"], 150)
        self.assertEqual(len(client.calls), 1)
        trace = inspect_trace(self.workspace)
        by_id = {node["span_id"]: node for node in trace["spans"]}
        child = next(n for n in trace["spans"] if n["name"] == "subagent")
        self.assertEqual(by_id[child["parent_span_id"]]["name"], "tool")

    def test_delegation_has_injected_client_and_accounting(self):
        client = _ScriptedClient([
            called(_FakeToolCall("deleg", "delegate_task", {"task": "inspect", "role": "reader"})),
            _FakeResponse("child findings"), _FakeResponse("done"),
        ])
        metrics = self.harness(client).run(self.prompt)
        self.assertEqual(metrics["agents"]["sub_reader"]["llm_calls"], 1)
        self.assertEqual(metrics["total_tokens"], 450)
        self.assertIn("child findings", client.calls[-1]["messages"][-1]["content"])

    def test_hysteresis_and_prefix_change_after_third_message(self):
        history = [{"role": "user", "content": "fixed"}] * 5
        history += [{"role": "tool", "content": "word " * 700, "tool_call_id": str(i)} for i in range(7)]
        original, count = batch_mask_observations(history, self.workspace, high=10000, low=1000)
        self.assertIs(original, history)
        self.assertEqual(count, 0)
        self.assertEqual(common_prefix_ratio(history, [*history, {"role": "user", "content": "new"}]), 1.0)
        masked, count = batch_mask_observations(history, self.workspace, high=2000, low=1000)
        self.assertEqual(count, 1)
        self.assertLess(common_prefix_ratio(history, masked), 1.0)
        messages = [{"role": "assistant", "content": "受限于上下文长度，先总结一下"}]
        self.assertTrue(detect_anxiety(messages, enabled=True))
        self.assertFalse(detect_anxiety(messages, enabled=True, verified=True))

    def test_two_workspaces_write_without_global_mutation(self):
        one, two = self.root / "one", self.root / "two"
        clients = [_ScriptedClient([called(_FakeToolCall("w", "write_file", {"path": "out.txt", "content": text})),
                                    _FakeResponse("done")]) for text in ("one", "two")]
        original = config.WORKSPACE

        def run(workspace, client):
            plan = route_task(self.prompt, "fast")
            HarnessV3(get_profile(plan.profile_name), plan, workspace, client=client,
                      user_memory_path=self.root / "preferences.json").run(self.prompt)

        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(run, [one, two], clients))
        self.assertEqual(config.WORKSPACE, original)
        self.assertEqual([(path / "out.txt").read_text() for path in (one, two)], ["one", "two"])

    def test_workbench_accepts_exactly_one_concurrent_start(self):
        runtime = WorkbenchRuntime(workspace_root=self.workspace, client=object())
        entered, release = Event(), Event()

        class SlowRun:
            def __init__(self, *args, **kwargs):
                pass

            def run(self, *args, **kwargs):
                entered.set()
                release.wait(5)

        with patch("harness.HarnessV3", SlowRun):
            try:
                with self.assertRaises(ValueError):
                    runtime.start_run({"prompt": ""})
                runtime.start_run({"prompt": self.prompt, "auto_preview": False})
                self.assertTrue(entered.wait(5))
                with self.assertRaises(RuntimeError):
                    runtime.start_run({"prompt": "duplicate", "auto_preview": False})
            finally:
                release.set()
                if runtime._run_thread:
                    runtime._run_thread.join(5)

    def test_sse_cursor_replays_past_memory_ring_and_restart(self):
        runtime = WorkbenchRuntime(workspace_root=self.workspace, client=object())
        _, wakeup = runtime.subscribe()
        for i in range(510):
            runtime.emit("test", {"i": i})
        self.assertEqual([ev["seq"] for ev in runtime.events_after(2)], list(range(3, 511)))
        self.assertEqual(wakeup.qsize(), 1)
        restarted = WorkbenchRuntime(workspace_root=self.workspace)
        self.assertEqual(restarted.emit("resumed", {})["seq"], 511)
        replay, subscriber = restarted.subscribe(509)
        self.assertEqual([item["seq"] for item in replay], [510, 511])
        restarted.unsubscribe(subscriber)

    def test_sse_uses_last_event_id_over_http(self):
        runtime = WorkbenchRuntime(workspace_root=self.workspace, client=object())
        for i in range(4):
            runtime.emit("test", {"i": i})
        with WorkbenchHTTPServer(("127.0.0.1", 0), runtime) as server:
            worker = Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                with closing(HTTPConnection("127.0.0.1", server.server_port, timeout=5)) as client:
                    client.request("GET", "/api/events", headers={"Last-Event-ID": "2"})
                    response = client.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.readline().strip(), b"id: 3")
                    self.assertIn(b'"seq": 3', response.readline())
                    self.assertEqual(response.readline().strip(), b"")
                    self.assertEqual(response.readline().strip(), b"id: 4")
            finally:
                server.shutdown()
                worker.join(5)

    def test_dual_bucket_recovers_reservation_and_waits_atomically(self):
        now = [0.0]

        def advance(seconds):
            now[0] += seconds

        bucket = DualTokenBucket(2, 120, clock=lambda: now[0], sleep=advance)
        first = bucket.acquire(100)
        bucket.reconcile(first, 40)
        bucket.acquire(80)
        self.assertEqual(bucket.available, [0, 0])
        bucket.acquire(100, timeout=60)
        self.assertAlmostEqual(now[0], 50.0)
