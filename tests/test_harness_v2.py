"""
Comprehensive offline test suite for Harness v2.
Verifies every architectural upgrade without requiring an external LLM API key.
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

# Ensure Harness_v2 root is importable
ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import config
import context
import tools
from agents import Agent
from harness import HarnessV2
from memory import MemoryStore
from profiles import get_profile
from protocol import (
    AcceptanceCriterion,
    ACResult,
    ContractProposal,
    ContractVerdict,
    EvalReport,
    MessageBus,
)
from router import route_task
from telemetry import BudgetExceededError, TelemetryTracker


class _FakeUsage:
    def __init__(self, prompt_tokens=100, completion_tokens=50, cached_tokens=60):
        self.prompt_tokens = prompt_tokens
        self.completion_tokens = completion_tokens
        self.prompt_tokens_details = SimpleNamespace(cached_tokens=cached_tokens)


class _FakeToolCall:
    def __init__(self, cid: str, name: str, arguments: dict):
        self.id = cid
        self.function = SimpleNamespace(name=name, arguments=json.dumps(arguments))


class _FakeResponse:
    def __init__(self, content: str = "", tool_calls=None, finish_reason: str = "stop", usage=None):
        msg = SimpleNamespace(content=content, tool_calls=tool_calls or [])
        choice = SimpleNamespace(message=msg, finish_reason=finish_reason)
        self.choices = [choice]
        self.usage = usage or _FakeUsage()


class _ScriptedClient:
    """Deterministic mock OpenAI client returning scripted responses in sequence."""

    def __init__(self, responses: list[_FakeResponse]):
        self._responses = list(responses)
        self.calls: list[dict] = []
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    def _create(self, **kwargs):
        self.calls.append(kwargs)
        if not self._responses:
            return _FakeResponse(content="done")
        return self._responses.pop(0)


class TestHarnessV2(unittest.TestCase):
    def setUp(self):
        self._orig_ws = config.WORKSPACE
        self._orig_cost = config.MAX_COST_USD
        self._orig_tokens = config.MAX_TOTAL_TOKENS
        self._orig_planner = config.ENABLE_PLANNER
        self._orig_contract = config.ENABLE_CONTRACT
        self._orig_eval = config.ENABLE_EVALUATOR
        self._tmp = tempfile.TemporaryDirectory()
        self.ws = Path(self._tmp.name) / "ws"
        self.ws.mkdir(parents=True, exist_ok=True)
        self.user_mem = Path(self._tmp.name) / "user_prefs.json"
        config.WORKSPACE = str(self.ws)
        config.MAX_COST_USD = 0.0
        config.MAX_TOTAL_TOKENS = 0
        config.ENABLE_PLANNER = True
        config.ENABLE_CONTRACT = True
        config.ENABLE_EVALUATOR = True

    def tearDown(self):
        config.WORKSPACE = self._orig_ws
        config.MAX_COST_USD = self._orig_cost
        config.MAX_TOTAL_TOKENS = self._orig_tokens
        config.ENABLE_PLANNER = self._orig_planner
        config.ENABLE_CONTRACT = self._orig_contract
        config.ENABLE_EVALUATOR = self._orig_eval
        self._tmp.cleanup()

    # ------------------------------------------------------------------
    # 1. Structured Communication Protocol (eliminates "NOT APPROVED" bug)
    # ------------------------------------------------------------------
    def test_structured_protocol_strict_verdict_and_bus(self):
        # Strictly rejects free-text "NOT APPROVED" instead of falsely matching substring "APPROVED"
        with self.assertRaises(ValueError):
            ContractVerdict(round_num=1, verdict="NOT APPROVED")  # type: ignore[arg-type]

        v_rej = ContractVerdict(round_num=1, verdict="NEEDS_REVISION", revision_notes=["Add DOM test"])
        self.assertFalse(v_rej.is_approved)

        v_ok = ContractVerdict(round_num=1, verdict="APPROVED")
        self.assertTrue(v_ok.is_approved)

        bus = MessageBus(self.ws)
        proposal = ContractProposal(
            round_num=1,
            scope="Render 118 periodic elements",
            deliverables=["src/main.tsx"],
            criteria=[AcceptanceCriterion(id="AC-1", description="118 cells rendered", tier="A", verify_cmd="npm test")],
        )
        bus.save_contract(proposal)
        bus.save_verdict(v_ok)

        loaded_c = bus.load_contract(1)
        loaded_v = bus.load_verdict(1)
        self.assertIsNotNone(loaded_c)
        self.assertEqual(loaded_c.criteria[0].id, "AC-1")
        self.assertTrue(loaded_v.is_approved)

        # Optimistic lock catches stale concurrent writes
        cur_ver = bus._read_state()["version"]
        with self.assertRaises(RuntimeError):
            bus.update_state_cas(cur_ver - 1, lambda s: s.update({"bad": True}))

        # Structured EvalReport + artifact pointer
        (self.ws / "spec.md").write_text("# Spec\nBuild app\n", encoding="utf-8")
        ptr = bus.register_artifact("spec", "spec.md", "Main spec")
        self.assertGreater(ptr.byte_size, 0)
        bus.save_eval(
            EvalReport(
                round_num=1,
                scores={"Functionality": 9.0, "Craft": 8.0},
                average_score=8.5,
                passed=True,
                ac_results=[ACResult(id="AC-1", passed=True, evidence="118 cells found")],
                recommendation="PASS",
            )
        )
        ev = bus.load_eval(1)
        self.assertEqual(ev.average_score, 8.5)
        self.assertEqual(len(bus.read_events("eval.submitted")), 1)

    # ------------------------------------------------------------------
    # 2. Cache-Aware Context Engine (Reversible Observation Masking + Pinned)
    # ------------------------------------------------------------------
    def test_reversible_observation_masking_and_prefix_stability(self):
        big_output = "HEADER_LINE\n" + ("x = 1234567890\n" * 200)
        msgs = [
            {"role": "system", "content": "You are a coding agent."},
            {"role": "user", "pinned": True, "content": "Fix bug in parser."},
        ]
        # Add 8 tool turns so older ones fall outside window=4
        for i in range(8):
            cid = f"tc_{i}"
            msgs.append({"role": "assistant", "content": None, "tool_calls": [{"id": cid, "type": "function", "function": {"name": "read_file", "arguments": f'{{"path":"f{i}.py"}}'}}]})
            msgs.append({"role": "tool", "tool_call_id": cid, "content": big_output if i < 4 else "short ok"})

        before_tokens = context.count_tokens(msgs)
        fp_before = context.compute_prefix_fingerprint(msgs, prefix_len=2)
        masked_msgs, masked_count = context.mask_old_observations(msgs, workspace=self.ws, window=4, min_chars=500)
        after_tokens = context.count_tokens(masked_msgs)
        fp_after = context.compute_prefix_fingerprint(masked_msgs, prefix_len=2)

        self.assertEqual(masked_count, 4)
        self.assertLess(after_tokens, before_tokens * 0.4)
        self.assertEqual(fp_before, fp_after)  # System + pinned prefix untouched!

        # Reversibly recover exact original content via read_observation tool
        obs = next((self.ws / ".harness" / "observations").glob("obs_*.txt"))
        recovered = tools.read_observation(obs.stem)
        self.assertEqual(recovered, big_output)

        # Add enough tokens (>3000) in non-pinned turns so Stage 2 token-budget compaction triggers
        long_thought = "Analyzing module dependencies and checking invariants. " * 60
        for i in range(6):
            masked_msgs.append({"role": "assistant", "content": f"Step {i}: {long_thought}"})
            masked_msgs.append({"role": "user", "content": f"Proceed with step {i + 1}."})

        # Token-budget compaction keeps pinned messages intact and summarizes only middle cold history
        compacted = context.compact_messages(masked_msgs, lambda m: "summary of earlier work", role="builder")
        self.assertEqual(compacted[0]["role"], "system")
        self.assertEqual(compacted[1]["content"], "Fix bug in parser.")
        self.assertIn("[COMPACTED CONTEXT", compacted[2]["content"])
        self.assertLess(len(compacted), len(masked_msgs))

    # ------------------------------------------------------------------
    # 3. Three-Layer Persistent Preference Memory + Anti-Rot Guardrails
    # ------------------------------------------------------------------
    def test_three_layer_memory_promotion_glob_and_decay(self):
        (self.ws / "CLAUDE.md").write_text("Always run `pytest -q` before commit.", encoding="utf-8")
        store = MemoryStore(self.ws, user_store_path=self.user_mem)

        store.set_entry("pkg_manager", "pnpm", scope="user", status="active")
        store.set_entry("test_cmd", "npm test", scope="repo", status="active")

        # Implicit agent lesson starts as `proposed` -> NOT injected into active prompt yet
        store.propose("crlf_rule", "Never mutate CRLF files with raw regex scripts", scope="episodic", path_globs=["*.ts", "*.tsx"], commit_sha="abc1111")
        self.assertEqual(store.render_scoped_rules(["src/App.tsx"]), "")

        # Approve -> now triggers ONLY for matching glob paths
        self.assertTrue(store.approve("crlf_rule", scope="episodic"))
        self.assertIn("crlf_rule", store.render_scoped_rules(["src/App.tsx"]))
        self.assertEqual(store.render_scoped_rules(["README.md"]), "")

        # Static prefix includes User + Repo + CLAUDE.md deterministically
        prefix1 = store.render_prefix_prompt()
        prefix2 = store.render_prefix_prompt()
        self.assertEqual(prefix1, prefix2)
        self.assertIn("pnpm", prefix1)
        self.assertIn("pytest -q", prefix1)

        # Staleness decay when repo moves to a new commit
        store.record_conflict("crlf_rule", scope="episodic", penalty=0.4)
        decayed = store.decay_stale_memories("def9999", min_confidence=0.4)
        self.assertEqual(decayed, 1)
        self.assertEqual(store.render_scoped_rules(["src/App.tsx"]), "")

    # ------------------------------------------------------------------
    # 4. Surgical CRLF-Safe edit_file + grep_code + SafetyPolicy
    # ------------------------------------------------------------------
    def test_edit_file_crlf_safe_and_loud_failures(self):
        target = self.ws / "sample.ts"
        target.write_bytes(b"const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n")

        # Search block uses LF (`\n`), file uses CRLF (`\r\n`) -> must match & preserve CRLF!
        res = tools.edit_file("sample.ts", "const a = 1;\nconst b = 2;", "const a = 10;\nconst b = 20;")
        self.assertIn("preserved CRLF", res)
        self.assertEqual(target.read_bytes(), b"const a = 10;\r\nconst b = 20;\r\nconst c = 3;\r\n")

        # Missing match MUST fail loudly (never silent no-op like _patch.mjs!)
        miss = tools.edit_file("sample.ts", "nonexistent", "x")
        self.assertTrue(miss.startswith("[error]"))

        # Ambiguous match without replace_all=True MUST fail loudly
        (self.ws / "dup.py").write_text("x = 1\nx = 1\n", encoding="utf-8")
        amb = tools.edit_file("dup.py", "x = 1", "x = 2")
        self.assertIn("matched 2 times", amb)

        # grep_code locates symbols accurately
        g = tools.grep_code(r"const b = 20", file_glob="*.ts")
        self.assertIn("sample.ts:2:", g)

        # SafetyPolicy blocks dangerous commands
        blocked = tools.run_bash("rm -rf /")
        self.assertIn("Blocked dangerous command", blocked)

    # ------------------------------------------------------------------
    # 5. Parallel Read-Only Tool Execution + Budget Circuit Breaker
    # ------------------------------------------------------------------
    def test_parallel_read_tools_and_budget_breaker(self):
        (self.ws / "a.txt").write_text("alpha", encoding="utf-8")
        (self.ws / "b.txt").write_text("beta", encoding="utf-8")

        client = _ScriptedClient([
            _FakeResponse(
                content="Reading both files in parallel",
                tool_calls=[
                    _FakeToolCall("c1", "read_file", {"path": "a.txt"}),
                    _FakeToolCall("c2", "read_file", {"path": "b.txt"}),
                ],
                finish_reason="tool_calls",
                usage=_FakeUsage(prompt_tokens=1000, completion_tokens=200, cached_tokens=700),
            ),
            _FakeResponse(content="All done", tool_calls=[], finish_reason="stop"),
        ])
        tel = TelemetryTracker(self.ws)
        agent = Agent("fast_coder", "system", telemetry=tel, client=client)
        out = agent.run("Read a.txt and b.txt")

        self.assertEqual(out, "All done")
        snap = tel.snapshot()
        self.assertEqual(snap["agents"]["fast_coder"]["parallel_tool_batches"], 1)
        self.assertGreater(snap["cache_hit_ratio"], 0.5)

        # Budget circuit breaker pauses gracefully when MAX_TOTAL_TOKENS is exceeded
        config.MAX_TOTAL_TOKENS = 500
        with self.assertRaises(BudgetExceededError):
            tel.check_budget()

    # ------------------------------------------------------------------
    # 6. Dynamic Router & Bitter-Lesson Ablation Flags
    # ------------------------------------------------------------------
    def test_router_modes_and_ablation(self):
        p_fast = route_task("Build an interactive periodic table with search and filters", "auto")
        self.assertEqual(p_fast.mode, "fast")
        self.assertFalse(p_fast.use_contract)
        self.assertTrue(p_fast.inner_loop_verify)

        p_thorough = route_task("Design a distributed multi-service architecture with authentication and database migration", "auto")
        self.assertEqual(p_thorough.mode, "thorough")
        self.assertTrue(p_thorough.use_contract)

        # Ablation disables contract even in thorough mode
        config.ENABLE_CONTRACT = False
        p_ablated = route_task("Design a distributed multi-service architecture", "thorough")
        self.assertFalse(p_ablated.use_contract)

    # ------------------------------------------------------------------
    # 7. Process-Tree Timeout Kill Regression (no hang on grandchild processes)
    # ------------------------------------------------------------------
    def test_process_tree_timeout_does_not_hang(self):
        t0 = time.time()
        cmd = f'"{sys.executable}" -c "import subprocess, sys, time; subprocess.Popen([sys.executable, \'-c\', \'import time; time.sleep(60)\']); time.sleep(60)"'
        res = tools.run_bash(cmd, timeout=2)
        elapsed = time.time() - t0
        self.assertIn("timed out after 2s", res)
        self.assertLess(elapsed, 15.0)

    # ------------------------------------------------------------------
    # 8. End-to-End Fast-Mode HarnessV2 Run with Scripted Client
    # ------------------------------------------------------------------
    def test_end_to_end_harness_v2_fast_mode(self):
        client = _ScriptedClient([
            _FakeResponse(
                content="Creating minimal app",
                tool_calls=[_FakeToolCall("c1", "write_file", {"path": "app.py", "content": "print('hello v2')\n"})],
                finish_reason="tool_calls",
            ),
            _FakeResponse(
                content="Verifying via quick_verify",
                tool_calls=[_FakeToolCall("c2", "quick_verify", {"commands": [f'"{sys.executable}" app.py']})],
                finish_reason="tool_calls",
            ),
            _FakeResponse(content="Verified and ready.", tool_calls=[], finish_reason="stop"),
        ])
        plan = route_task("Build a simple hello script", "fast")
        harness = HarnessV2(
            profile=get_profile(plan.profile_name),
            plan=plan,
            workspace=self.ws,
            user_memory_path=self.user_mem,
            client=client,
        )
        metrics = harness.run("Build a simple hello script")
        self.assertTrue((self.ws / "app.py").exists())
        self.assertTrue((self.ws / ".harness" / "metrics.json").exists())
        self.assertTrue((self.ws / ".harness" / "events.jsonl").exists())
        self.assertEqual(metrics["mode"], "fast")

    # ------------------------------------------------------------------
    # 9. End-to-End Thorough-Mode Contract Negotiation + Structured Eval
    # ------------------------------------------------------------------
    def test_end_to_end_thorough_contract_revision_and_eval(self):
        client = _ScriptedClient([
            # Planner writes spec.md
            _FakeResponse("Planning", [_FakeToolCall("p1", "write_file", {"path": "spec.md", "content": "# Spec\nBuild API\n"})], "tool_calls"),
            _FakeResponse("Spec done", [], "stop"),
            # Contract proposer round 1 attempt 1
            _FakeResponse("Proposing", [_FakeToolCall("cp1", "submit_contract", {
                "round_num": 1, "scope": "Core API", "deliverables": ["api.py"],
                "criteria": [{"id": "AC-1", "description": "prints ok", "tier": "A", "verify_cmd": "python api.py"}],
            })], "tool_calls"),
            _FakeResponse("Submitted", [], "stop"),
            # Reviewer rejects with NEEDS_REVISION (must NOT falsely approve!)
            _FakeResponse("Reviewing", [_FakeToolCall("cr1", "review_contract", {
                "round_num": 1, "verdict": "NEEDS_REVISION", "revision_notes": ["Add AC-2 edge test"],
            })], "tool_calls"),
            _FakeResponse("Needs revision", [], "stop"),
            # Proposer revises
            _FakeResponse("Revising", [_FakeToolCall("cp2", "submit_contract", {
                "round_num": 1, "scope": "Core API + edge test", "deliverables": ["api.py"],
                "criteria": [
                    {"id": "AC-1", "description": "prints ok", "tier": "A"},
                    {"id": "AC-2", "description": "handles empty input", "tier": "A"},
                ],
            })], "tool_calls"),
            _FakeResponse("Revised", [], "stop"),
            # Reviewer approves
            _FakeResponse("Approving", [_FakeToolCall("cr2", "review_contract", {
                "round_num": 1, "verdict": "APPROVED", "revision_notes": [],
            })], "tool_calls"),
            _FakeResponse("Approved", [], "stop"),
            # Builder writes api.py
            _FakeResponse("Building", [_FakeToolCall("b1", "write_file", {"path": "api.py", "content": "print('ok')\n"})], "tool_calls"),
            _FakeResponse("Built", [], "stop"),
            # Evaluator submits structured EvalReport passing threshold
            _FakeResponse("Evaluating", [_FakeToolCall("e1", "submit_evaluation", {
                "round_num": 1,
                "scores": {"Functionality": 9.0, "Design": 8.0, "Craft": 9.0},
                "passed": True,
                "recommendation": "PASS",
                "ac_results": [{"id": "AC-1", "passed": True, "evidence": "ok"}],
            })], "tool_calls"),
            _FakeResponse("Evaluated", [], "stop"),
        ])
        plan = route_task("Design a distributed multi-service architecture", "thorough")
        harness = HarnessV2(
            profile=get_profile(plan.profile_name),
            plan=plan,
            workspace=self.ws,
            user_memory_path=self.user_mem,
            client=client,
        )
        metrics = harness.run("Design a distributed multi-service architecture")
        self.assertEqual(metrics["mode"], "thorough")
        self.assertTrue((self.ws / "api.py").exists())
        verdict = harness.bus.load_verdict(1)
        self.assertIsNotNone(verdict)
        self.assertTrue(verdict.is_approved)
        ev = harness.bus.load_eval(1)
        self.assertIsNotNone(ev)
        self.assertTrue(ev.passed)
        self.assertGreaterEqual(ev.average_score, 8.5)
        # Verify revision actually happened (2 contract.proposed events)
        self.assertEqual(len(harness.bus.read_events("contract.proposed")), 2)


if __name__ == "__main__":
    unittest.main()
