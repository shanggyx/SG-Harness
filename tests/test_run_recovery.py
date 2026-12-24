from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from dataclasses import asdict
from pathlib import Path
from unittest.mock import patch

import config
import tools
from checkpoint import RunCheckpoint, RunPaused, process_lock
from harness import HarnessV2
from profiles import get_profile
from router import ExecutionPlan, route_task
from scheduler import TaskQueue
from test_harness_v2 import _FakeResponse, _FakeToolCall, _ScriptedClient


def tool_response(*calls):
    return _FakeResponse(tool_calls=list(calls), finish_reason="tool_calls")


def write_call(cid, path, content):
    return _FakeToolCall(cid, "write_file", {"path": path, "content": content})


class TestRunRecovery(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.ws = self.root / "app"
        self.prompt = "Create a text fixture"
        self.plan = route_task(self.prompt, "fast")
        self.settings = patch.multiple(config, MAX_COST_USD=0, MAX_TOTAL_TOKENS=0)
        self.settings.start()
        self.addCleanup(self.settings.stop)

    def harness(self, client, workspace=None, plan=None):
        plan = plan or self.plan
        return HarnessV2(get_profile(plan.profile_name), plan, workspace or self.ws,
                         self.root / "user.json", client)

    def state(self):
        return RunCheckpoint(self.ws).load()

    def test_resume_keeps_tool_results_and_accumulates_telemetry(self):
        first = _ScriptedClient([tool_response(write_call("w1", "app.txt", "version 1"))])
        create = first.chat.completions.create

        def interrupt_next(**kwargs):
            if first.calls:
                raise KeyboardInterrupt
            return create(**kwargs)

        first.chat.completions.create = interrupt_next
        with self.assertRaises(KeyboardInterrupt):
            self.harness(first).run(self.prompt)
        saved = self.state()
        self.assertEqual((saved["status"], saved["phase"], saved["agent"]["step"]),
                         ("interrupted", "build", 1))
        second = _ScriptedClient([_FakeResponse("done")])
        with patch.object(tools, "execute_tool", wraps=tools.execute_tool) as dispatch:
            metrics = self.harness(second).run(self.prompt, continue_run=True)
        dispatch.assert_not_called()
        self.assertEqual(second.calls[0]["messages"][-1]["tool_call_id"], "w1")
        self.assertEqual((self.ws / "app.txt").read_text(), "version 1")
        self.assertEqual(metrics["agents"]["fast_coder"]["llm_calls"], 2)
        self.assertEqual(self.state()["run_id"], saved["run_id"])
        self.assertEqual(self.state()["status"], "completed_unverified")

    def test_inflight_write_is_reported_and_dependent_calls_are_skipped(self):
        first = _ScriptedClient([tool_response(
            write_call("first", "first.txt", "changed"),
            write_call("second", "second.txt", "also changed"),
        )])
        dispatch = tools.execute_tool

        def interrupt_after_write(name, args):
            dispatch(name, args)
            raise KeyboardInterrupt

        with patch.object(tools, "execute_tool", side_effect=interrupt_after_write):
            with self.assertRaises(KeyboardInterrupt):
                self.harness(first).run(self.prompt)
        self.assertTrue(self.state()["agent"]["pending"]["in_flight"])
        second = _ScriptedClient([_FakeResponse("inspected")])
        self.harness(second).run(self.prompt, continue_run=True)
        tool_msgs = [m for m in second.calls[0]["messages"] if m["role"] == "tool"]
        self.assertEqual([m["tool_call_id"] for m in tool_msgs], ["first", "second"])
        self.assertIn("unknown", tool_msgs[0]["content"])
        self.assertIn("Skipped", tool_msgs[1]["content"])
        self.assertEqual((self.ws / "first.txt").read_text(), "changed")
        self.assertFalse((self.ws / "second.txt").exists())

    def test_resume_evaluation_skips_completed_plan_and_build(self):
        plan = route_task(self.prompt, "balanced")
        plan.max_rounds = 1
        first = _ScriptedClient([_FakeResponse("planned"), _FakeResponse("built")])
        create = first.chat.completions.create

        def interrupt_evaluation(**kwargs):
            if len(first.calls) == 2:
                raise KeyboardInterrupt
            return create(**kwargs)

        first.chat.completions.create = interrupt_evaluation
        with self.assertRaises(KeyboardInterrupt):
            self.harness(first, plan=plan).run(self.prompt)
        self.assertEqual(self.state()["phase"], "evaluate")
        second = _ScriptedClient([
            tool_response(_FakeToolCall("e1", "submit_evaluation", {
                "round_num": 1, "scores": {"quality": 9}, "passed": True, "recommendation": "PASS",
            })),
            _FakeResponse("evaluated"),
        ])
        metrics = self.harness(second, plan=plan).run(self.prompt, continue_run=True)
        self.assertIn("Evaluation round 1", second.calls[0]["messages"][1]["content"])
        self.assertEqual(self.state()["scores"], [9.0])
        self.assertEqual(self.state()["status"], "completed_failed_acceptance")
        self.assertEqual({k: v["llm_calls"] for k, v in metrics["agents"].items()},
                         {"planner": 1, "builder": 1, "evaluator": 2})

    def test_cli_recovers_after_process_exits_without_cleanup(self):
        script = """
import os
import sys
sys.path.insert(0, "tests")
import agents
from harness import main
from test_run_recovery import tool_response, write_call
from test_harness_v2 import _FakeResponse, _ScriptedClient

resuming = "--continue-run" in sys.argv
client = _ScriptedClient([tool_response(write_call("w1", "app.txt", "durable"))])

def respond(**kwargs):
    if resuming:
        assert kwargs["messages"][-1]["tool_call_id"] == "w1"
        return _FakeResponse("finished")
    if client.calls:
        os._exit(77)
    return client._create(**kwargs)

client.chat.completions.create = respond
agents.get_client = lambda: client
main()
"""
        env = {
            **os.environ,
            "OPENAI_API_KEY": "offline",
            "HARNESS_USER_MEMORY": str(self.root / "user.json"),
            "ENABLE_ANXIETY_DETECTION": "false",
            "MAX_COST_USD": "0",
            "MAX_TOTAL_TOKENS": "0",
            "PYTHONDONTWRITEBYTECODE": "1",
        }

        def run_cli(*args):
            return subprocess.run(
                [sys.executable, "-c", script, *args], env=env,
                cwd=Path(__file__).resolve().parent.parent,
                capture_output=True, text=True, errors="replace", timeout=30,
            )

        stopped = run_cli("--resume", str(self.ws), "--mode", "fast", self.prompt)
        self.assertEqual(stopped.returncode, 77, stopped.stderr)
        self.assertEqual(self.state()["status"], "running")
        resumed = run_cli("--continue-run", str(self.ws))
        self.assertEqual(resumed.returncode, 0, resumed.stderr)
        self.assertEqual(self.state()["status"], "completed_unverified")
        self.assertEqual((self.ws / "app.txt").read_text(), "durable")

    def test_context_reset_keeps_execution_checkpoint(self):
        client = _ScriptedClient([_FakeResponse("handoff"), _FakeResponse("done")])
        with patch.object(config, "RESET_THRESHOLD", 1):
            metrics = self.harness(client).run(self.prompt)
        self.assertEqual(metrics["agents"]["fast_coder"]["llm_calls"], 1)
        self.assertEqual(metrics["agents"]["summarizer"]["llm_calls"], 1)
        self.assertIn("handoff", client.calls[1]["messages"][-1]["content"])
        self.assertEqual(self.state()["status"], "completed_unverified")

    def test_budget_pause_persists_consumption(self):
        client = _ScriptedClient([tool_response(write_call("w1", "app.txt", "v1"))])
        retry = _ScriptedClient([_FakeResponse("done")])
        with (patch.object(config, "MIN_COMPLETION_TOKENS", 64),
              patch("llm_gateway.context.count_tokens", return_value=80),
              patch("llm_gateway._schema_tokens", return_value=0)):
            config.MAX_TOTAL_TOKENS = 670
            with self.assertRaises(RunPaused):
                self.harness(client).run(self.prompt)
            self.assertEqual(self.state()["status"], "budget_paused")
            self.assertEqual(self.state()["metrics"]["total_tokens"], 150)
            self.assertEqual(client.calls[0]["max_tokens"], 78)
            with self.assertRaises(RunPaused):
                self.harness(retry).run(self.prompt, continue_run=True)
            self.assertEqual(retry.calls, [])
            config.MAX_TOTAL_TOKENS = 1000
            self.harness(retry).run(self.prompt, continue_run=True)
        self.assertEqual(self.state()["metrics"]["total_tokens"], 300)

    def test_continue_after_max_agent_iterations_grants_fresh_session_budget(self):
        # Reaching MAX_AGENT_ITERATIONS pauses cleanly, and Continue MUST make progress
        # instead of immediately re-triggering MAX_AGENT_ITERATIONS on cumulative step count.
        first = _ScriptedClient([
            tool_response(write_call("w1", "a.txt", "1")),
            tool_response(write_call("w2", "b.txt", "2")),
        ])
        with patch.object(config, "MAX_AGENT_ITERATIONS", 2):
            with self.assertRaises(RunPaused) as ctx:
                self.harness(first).run(self.prompt)
            self.assertIn("MAX_AGENT_ITERATIONS=2", str(ctx.exception))
            saved = self.state()
            self.assertEqual((saved["status"], saved["agent"]["step"]), ("paused", 2))

            second = _ScriptedClient([
                tool_response(write_call("w3", "c.txt", "3")),
                _FakeResponse("all done"),
            ])
            metrics = self.harness(second).run(self.prompt, continue_run=True)
            self.assertEqual(self.state()["status"], "completed_unverified")
            self.assertEqual(metrics["agents"]["fast_coder"]["llm_calls"], 4)
            self.assertEqual((self.ws / "c.txt").read_text(), "3")

    def test_priority_preemption_preserves_workspace_and_fifo(self):
        queue = TaskQueue(self.root / "queue")
        low = queue.submit("low", 10, asdict(self.plan), {})
        peer = queue.submit("same priority", 10, asdict(self.plan), {})
        order = []
        urgent = None

        def run_job(job, should_preempt):
            nonlocal urgent
            order.append(job.prompt)
            state = queue.state(job)
            if job == low and state is None:
                client = _ScriptedClient([tool_response(
                    write_call("w1", "app.txt", "low"),
                    write_call("w2", "after.txt", "continued"),
                )])
                dispatch = tools.execute_tool

                def submit_after_first_tool(name, args):
                    nonlocal urgent
                    result = dispatch(name, args)
                    urgent = TaskQueue(queue.directory).submit("urgent", 100, asdict(self.plan), {})
                    return result

                with patch.object(tools, "execute_tool", side_effect=submit_after_first_tool):
                    self.harness(client, queue.workspace(job)).run(job.prompt, should_preempt=should_preempt)
            else:
                if job == urgent:
                    self.assertEqual(queue.state(low)["status"], "preempted")
                    self.assertFalse((queue.workspace(low) / "after.txt").exists())
                client = _ScriptedClient([
                    *([] if state else [tool_response(write_call("w3", "app.txt", job.prompt))]),
                    _FakeResponse("done"),
                ])
                self.harness(client, queue.workspace(job), ExecutionPlan(**job.plan)).run(
                    job.prompt, continue_run=bool(state), should_preempt=should_preempt,
                )
                if state:
                    msgs = client.calls[0]["messages"]
                    self.assertEqual([msg["tool_call_id"] for msg in msgs if msg["role"] == "tool"],
                                     ["w1", "w2"])

        self.assertEqual(queue.drain(run_job), 0)
        self.assertEqual(order, ["low", "urgent", "low", "same priority"])
        self.assertEqual((queue.workspace(low) / "app.txt").read_text(), "low")
        self.assertEqual((queue.workspace(urgent) / "app.txt").read_text(), "urgent")
        self.assertEqual(queue.state(peer)["status"], "completed_unverified")

    def test_workspaces_and_queue_workers_are_exclusive(self):
        queue = TaskQueue(self.root / "queue")
        with process_lock(queue.directory / "worker.lock"):
            with self.assertRaisesRegex(RuntimeError, "Already in use"):
                queue.drain(lambda *_: self.fail("Second worker started"))
        with process_lock(self.ws / ".harness" / "run.lock"):
            with self.assertRaisesRegex(RuntimeError, "Already in use"):
                self.harness(_ScriptedClient([])).run(self.prompt)
