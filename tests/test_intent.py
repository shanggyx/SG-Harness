from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from harness import HarnessV2
from profiles import get_profile
from router import route_task
from test_harness_v2 import _FakeResponse, _FakeToolCall, _ScriptedClient

ROOT = Path(__file__).resolve().parent.parent


class TestIntent(unittest.TestCase):
    def test_review_only_stage_keeps_global_protection(self):
        from desk import Desktop
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            app = Desktop(Path(tmp))
            with patch.object(app.pool, "plan", return_value={"steps":[]}):
                for prefix,locked in [("",False),("禁止修改。",True)]:
                    prompt=prefix+"修复边界。复核阶段独立只读核对实际文件。"
                    app.preview_task(dict(flow="pair",prompt=prompt))
                    self.assertEqual(app.ticket[2]["readonly"], locked)
                    self.assertEqual(app.ticket[2]["prompt"],prompt)

    def test_bilingual_intent_matrix(self):
        cases = json.loads((ROOT / "experiments" / "intent_cases.json").read_text(encoding="utf-8"))
        for case in cases:
            with self.subTest(prompt=case["prompt"]):
                plan = route_task(case["prompt"], resuming_existing=case["existing"])
                self.assertEqual((plan.intent, plan.mode), (case["intent"], case["mode"]))
                self.assertEqual(bool(plan.intent_evidence), plan.intent != "unclear")

    def test_read_only_intent_rejects_unexpected_write_tool(self):
        with tempfile.TemporaryDirectory() as tmp:
            workspace = Path(tmp)
            prompt = "Review the service, but do not edit it."
            plan = route_task(prompt, "thorough", resuming_existing=True)
            self.assertFalse(plan.use_planner or plan.use_evaluator or plan.inner_loop_verify)
            client = _ScriptedClient([
                _FakeResponse(tool_calls=[_FakeToolCall("w1", "write_file", {
                    "path": "code.py", "content": "unexpected",
                })], finish_reason="tool_calls"),
                _FakeResponse("Inspection notes"),
            ])
            run = HarnessV2(get_profile(plan.profile_name), plan, workspace,
                            workspace / ".harness" / "test_user.json", client)
            run.run(prompt)
            self.assertFalse((workspace / "code.py").exists())
            self.assertFalse((workspace / "spec.md").exists())
            self.assertIn("Tool unavailable", client.calls[1]["messages"][-1]["content"])
            self.assertEqual((workspace / ".harness" / "inspection.md").read_text(), "Inspection notes")
