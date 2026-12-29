#!/usr/bin/env python3
"""
Harness v2 — Next-Generation Adaptive Coding Agent Runtime.

Architectural upgrades over v1 (Harness_Engineering):
  1. Structured Control Plane (`protocol.py`): typed ContractProposal/ContractVerdict
     (strict enum — fixes v1's `"APPROVED" in "NOT APPROVED"` bug), EvalReport,
     artifact pointers, and thread-safe JSONL event bus.
  2. Cache-Aware Context Engine (`context.py`): zero-LLM reversible Observation
     Masking runs before compaction, pinned-prefix preservation, token-budget
     retention, and Prefix-Cache stability fingerprinting.
  3. Three-Layer Persistent Memory (`memory.py`): User preferences + Repo
     conventions (`CLAUDE.md`/`AGENTS.md`) + Episodic pitfall lessons with
     proposed->approved promotion, path-glob scoping, and commit staleness decay.
  4. Fast Adaptive Execution (`router.py` + `profiles/fast_coder.py`): dynamic
     complexity routing (`fast` 5-10 min single tight-loop vs `balanced` vs
     `thorough`), surgical CRLF-safe `edit_file`, `grep_code`, parallel read-only
     tool batches, inner-loop `quick_verify`, and Bitter-Lesson ablation flags.
  5. Real-Time Telemetry & Budget Circuit Breaker (`telemetry.py`): live token,
     cache-hit, stage timing, USD cost accounting, and graceful checkpoint on breach.

Usage:
  python harness.py "Build an interactive periodic table..."          # auto-routed
  python harness.py --mode fast "Build a Pomodoro timer"              # fast 5-10 min loop
  python harness.py --resume ./workspace/my_app "Add dark mode"       # iterative update w/ memory
  python harness.py --set-pref pkg_manager=pnpm --scope user          # persist preference
  python harness.py --show-memory
  python harness.py --approve-memory
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import re
import signal
import subprocess
import sys
import time
from dataclasses import asdict, replace
from datetime import datetime
from pathlib import Path
from uuid import uuid4

import config
import tools
from agents import Agent
from checkpoint import RunCheckpoint, RunPaused, RunPreempted, TERMINAL_STATUSES, process_lock
from math import isfinite
from types import MappingProxyType
from memory import MemoryStore
from profiles import get_profile, list_profiles
from profiles.base import BaseProfile
from protocol import MessageBus
from router import ExecutionPlan, route_task
from scheduler import TaskQueue
from skills import SkillRegistry
from telemetry import BudgetExceededError, TelemetryTracker
from run_context import RunContext, bind_run
from tracing import Trace, inspect_trace

log = logging.getLogger("harness")


def compute_eval_verdict(report, hard_gates: list[dict], threshold: float) -> bool:
    return bool(report and hard_gates and all(gate["passed"] for gate in hard_gates)
                and not report.blocking_bugs and isfinite(report.average_score)
                and threshold <= report.average_score <= 10)


class HarnessV3:
    def __init__(
        self,
        profile: BaseProfile,
        plan: ExecutionPlan,
        workspace: str | Path | None = None,
        user_memory_path: str | Path | None = None,
        client=None,
        on_event=None,
        poll_steer=None,
        keep_preview_alive: bool = False,
        settings: dict | None = None,
        approve_command=None,
        ask_user=None,
        refusal=None,
    ):
        self.profile = profile
        self.plan = plan
        self.workspace = Path(workspace or config.WORKSPACE).resolve()
        self.on_event = on_event
        self.poll_steer = poll_steer
        self.keep_preview_alive = keep_preview_alive
        self.memory = MemoryStore(self.workspace, user_store_path=user_memory_path)
        self.telemetry = TelemetryTracker(self.workspace)
        self.telemetry.mode = plan.mode
        self.ctx = RunContext(self.workspace, MappingProxyType({**_runtime_settings(), **(settings or {})}),
                              self.telemetry, client, self.memory, on_event, approve_command, ask_user=ask_user, refusal=refusal)

        self.skill_registry = SkillRegistry()
        loopback_rules = (
            "\n\n## Local Loopback & Port Isolation Rules\n"
            f"- The Harness Workbench UI is fixed on `http://{config.HARNESS_UI_HOST}:{config.HARNESS_UI_PORT}`.\n"
            f"- NEVER bind generated interactive web apps/pages to port `{config.HARNESS_UI_PORT}` or `0.0.0.0`.\n"
            "- Always bind generated web servers strictly to loopback `127.0.0.1` on a non-conflicting free port "
            "(prefer calling `allocate_app_port` or `start_preview_server`).\n"
        )
        # Deterministic static prefix = Skills catalog + sorted active Preferences + Loopback rules (Prefix-Cache safe)
        static_suffix = (
            self.skill_registry.build_catalog_prompt()
            + self.memory.render_prefix_prompt()
            + loopback_rules
        )

        if self.ctx.settings.get("DESKTOP"):
            static_suffix += ("\nFor this desktop session never commit, stage, or push changes unless the user "
                              "explicitly requests that. Request approval through tools. If available, delegate_task is a synchronous read-only investigation with a shared budget. Reply in the user's language.")
        decisions = []
        if self.ctx.settings.get("DESKTOP") and ask_user:
            from decisions import QUESTION_SCHEMA, INVENTORY_SCHEMA
            decisions = [QUESTION_SCHEMA, INVENTORY_SCHEMA]
            static_suffix += ("\nWhen the user wants to be asked or a consequential detail is missing, "
                              "call request_user_input by itself before acting. You may introduce the question in your reply. "
                              "Omit options for free text or offer 2-4 alternatives with their effects. Never ask for secrets. "
                              "A choice is guidance only, never authorization to execute or change permissions.")
        planner_cfg = profile.planner()
        builder_cfg = profile.builder()
        evaluator_cfg = profile.evaluator()
        proposer_cfg = profile.contract_proposer()
        reviewer_cfg = profile.contract_reviewer()
        read_tools = [s for s in tools.TOOL_SCHEMAS if s["function"]["name"] in tools.READ_ONLY_TOOLS]

        self.planner = (
            Agent(
                "planner",
                planner_cfg.system_prompt + static_suffix,
                use_tools=True,
                extra_tool_schemas=list(planner_cfg.extra_tool_schemas or []) + decisions,
                telemetry=self.telemetry,
                memory_store=self.memory,
                client=client,
                on_event=on_event,
                poll_steer=poll_steer,
                run_context=self.ctx,
            )
            if (plan.use_planner and planner_cfg.enabled)
            else None
        )

        builder_extras = list(builder_cfg.extra_tool_schemas)
        if plan.inner_loop_verify:
            existing_names = {s["function"]["name"] for s in builder_extras}
            for schema in tools.VERIFY_TOOL_SCHEMAS:
                if schema["function"]["name"] not in existing_names:
                    builder_extras.append(schema)

        inspect_only = plan.intent == "inspect"
        self.builder = Agent(
            "fast_coder" if plan.mode == "fast" else "builder",
            ("Inspect the workspace using read-only tools and report findings with evidence."
             if inspect_only else builder_cfg.system_prompt) + static_suffix,
            use_tools=True,
            extra_tool_schemas=decisions if inspect_only else builder_extras + decisions,
            tool_schemas=read_tools if inspect_only else None,
            telemetry=self.telemetry,
            memory_store=self.memory,
            client=client,
            on_event=on_event,
            poll_steer=poll_steer,
            run_context=self.ctx,
        )

        self.evaluator = (
            Agent(
                "evaluator",
                evaluator_cfg.system_prompt + self.memory.render_prefix_prompt() + loopback_rules,
                use_tools=True,
                tool_schemas=read_tools + tools.PROTOCOL_EVAL_SCHEMAS + [
                    s for s in tools.TOOL_SCHEMAS if s["function"]["name"] == "browser_test"
                ],
                telemetry=self.telemetry,
                memory_store=self.memory,
                client=client,
                on_event=on_event,
                poll_steer=poll_steer,
                run_context=self.ctx,
            )
            if (plan.use_evaluator and evaluator_cfg.enabled)
            else None
        )

        self.contract_proposer = (
            Agent(
                "contract_proposer",
                proposer_cfg.system_prompt,
                use_tools=True,
                tool_schemas=read_tools + [s for s in tools.PROTOCOL_CONTRACT_SCHEMAS
                                           if s["function"]["name"] == "submit_contract"],
                telemetry=self.telemetry,
                client=client,
                on_event=on_event,
                poll_steer=poll_steer,
                run_context=self.ctx,
            )
            if (plan.use_contract and proposer_cfg.enabled)
            else None
        )

        self.contract_reviewer = (
            Agent(
                "contract_reviewer",
                reviewer_cfg.system_prompt,
                use_tools=True,
                tool_schemas=read_tools + [s for s in tools.PROTOCOL_CONTRACT_SCHEMAS
                                           if s["function"]["name"] == "review_contract"],
                telemetry=self.telemetry,
                client=client,
                on_event=on_event,
                poll_steer=poll_steer,
                run_context=self.ctx,
            )
            if (plan.use_contract and reviewer_cfg.enabled)
            else None
        )

    def _emit(self, event_type: str, payload: dict) -> None:
        if self.on_event is not None:
            try:
                self.on_event(event_type, payload)
            except Exception:
                pass

    def _init_git_and_decay_memory(self) -> None:
        git_dir = self.workspace / ".git"
        if not git_dir.exists():
            for args in (
                ["init"],
                ["add", "-A", "--", ".", ":!.harness"],
                ["commit", "-m", "init", "--allow-empty"],
            ):
                subprocess.run(["git", *args], cwd=self.workspace, capture_output=True, timeout=60)
        else:
            r = subprocess.run(
                "git rev-parse --short HEAD",
                shell=True,
                cwd=self.workspace,
                capture_output=True,
                text=True,
                timeout=10,
            )
            sha = r.stdout.strip()
            if sha:
                decayed = self.memory.decay_stale_memories(sha)
                if decayed:
                    log.info(f"Decayed {decayed} stale episodic memory entries at commit {sha}.")

    def run(self, user_prompt: str, *, continue_run: bool = False,
            should_preempt=None) -> dict:
        checkpoint = RunCheckpoint(self.workspace)
        with process_lock(checkpoint.path.with_name("run.lock")):
            ignore_path = checkpoint.path.with_name(".gitignore")
            if not ignore_path.exists():
                ignore_path.write_text("*\n", encoding="utf-8")
            with bind_run(self.ctx):
                return self._run(user_prompt, checkpoint, continue_run, should_preempt)

    def _run(self, user_prompt, checkpoint, continue_run, should_preempt) -> dict:
        previous = checkpoint.load()
        if continue_run:
            if not previous or previous["status"] in TERMINAL_STATUSES:
                raise ValueError(f"No unfinished run in {self.workspace}")
            if ExecutionPlan(**previous["plan"]) != self.plan or previous["prompt"] != user_prompt:
                raise ValueError("The task and execution plan must match the original run.")
            self.telemetry.restore(previous["metrics"])
        else:
            if previous and previous["status"] not in TERMINAL_STATUSES:
                raise ValueError(f"Unfinished run in {self.workspace}. Use --continue-run.")
            checkpoint.data = {}
            checkpoint.save(
                schema=1, run_id=uuid4().hex, prompt=user_prompt, plan=asdict(self.plan),
                settings=dict(self.ctx.settings), status="running", reason="",
                phase="init", round=1, review_attempt=1, scores=[], agent=None,
                metrics=self.telemetry.snapshot(),
            )

        def safe_point():
            if should_preempt and should_preempt():
                raise RunPreempted("Higher-priority task queued")

        try:
            checkpoint.save(status="running", reason="", settings=dict(self.ctx.settings))
            self.bus = MessageBus(self.workspace)
            trace = Trace(self.workspace, checkpoint.data["run_id"])
            run_context = replace(self.ctx, trace=trace)
            self.bus.publish(
                "run.resumed" if continue_run else "run.started", "harness",
                {"run_id": checkpoint.data["run_id"], "phase": checkpoint.data["phase"],
                 "mode": self.plan.mode, "profile": self.profile.name()},
            )
            self._emit("run.resumed" if continue_run else "run.started", {
                "run_id": checkpoint.data["run_id"],
                "phase": checkpoint.data["phase"],
                "mode": self.plan.mode,
                "profile": self.profile.name(),
                "intent": self.plan.intent,
                "workspace": str(self.workspace),
            })
            log.info(
                "Intent: %s (%s) | Mode: %s | Workspace: %s",
                self.plan.intent or "legacy", self.plan.intent_evidence or "no explicit signal",
                self.plan.mode, self.workspace,
            )

            while checkpoint.data["phase"] != "finish":
                safe_point()
                phase = checkpoint.data["phase"]
                self._emit("phase.changed", {
                    "phase": phase,
                    "round": checkpoint.data["round"],
                    "review_attempt": checkpoint.data["review_attempt"],
                })
                started = time.monotonic()
                with bind_run(run_context), trace.span("phase", phase=phase, round=checkpoint.data["round"]):
                    updates = self._run_step(checkpoint, safe_point)
                if phase != "init":
                    round_num = checkpoint.data["round"]
                    stage = {
                        "planning": "planning",
                        "propose": f"contract_r{round_num}",
                        "review": f"contract_r{round_num}",
                        "revise": f"contract_r{round_num}",
                        "build": f"build_r{round_num}",
                        "evaluate": f"eval_r{round_num}",
                    }[phase]
                    self.telemetry.record_stage(
                        stage, time.monotonic() - started
                    )
                checkpoint.save(**updates, agent=None, metrics=self.telemetry.snapshot())

            status = checkpoint.data.get("outcome", "completed_unverified")
            self.telemetry.outcome = status
            self.telemetry.save()
            metrics = self.telemetry.snapshot()
            self.bus.publish(
                "run.completed", "harness", {**metrics, "run_id": checkpoint.data["run_id"]}
            )
            checkpoint.save(status=status, metrics=metrics)
            self._emit("run.completed", {
                "run_id": checkpoint.data["run_id"],
                "status": status,
                "metrics": metrics,
                "preview": tools.get_preview_server_info(),
            })
            log.info("Harness finished: %s | %s", status, self.telemetry.format_summary())
            return metrics
        except (KeyboardInterrupt, BudgetExceededError, RunPaused) as exc:
            status = (
                "interrupted" if isinstance(exc, KeyboardInterrupt)
                else "preempted" if isinstance(exc, RunPreempted)
                else "budget_paused" if isinstance(exc, BudgetExceededError)
                else "paused"
            )
            checkpoint.save(status=status, reason=str(exc), metrics=self.telemetry.snapshot())
            if isinstance(exc, RunPreempted):
                exc.run_id = checkpoint.data["run_id"]
            self._emit("run.paused", {"status": status, "reason": str(exc)})
            log.warning('%s. Resume with --continue-run "%s"', status, self.workspace)
            if isinstance(exc, BudgetExceededError):
                raise RunPaused(str(exc)) from exc
            raise
        except Exception as exc:
            checkpoint.save(status="failed", reason=type(exc).__name__)
            self._emit("run.failed", {"error": f"{type(exc).__name__}: {exc}"})
            raise
        finally:
            if not self.keep_preview_alive:
                tools.stop_dev_server()

    def _run_step(self, checkpoint: RunCheckpoint, safe_point) -> dict:
        state = checkpoint.data
        phase, round_num, prompt = state["phase"], state["round"], state["prompt"]
        attempt = state["review_attempt"]
        contract_phase = "propose" if self.contract_proposer and self.contract_reviewer else "build"

        def run_agent(agent: Agent, task: str) -> str:
            return agent.run(task, checkpoint=checkpoint, safe_point=safe_point)

        log.info("Phase: %s | round=%s | contract review=%s", phase, round_num, attempt)
        if phase == "init":
            if self.plan.intent != "inspect" and not self.ctx.settings.get("DESKTOP"):
                self._init_git_and_decay_memory()
            self.bus.reset_round_state()
            return {"phase": "planning"}

        if phase == "planning":
            if self.plan.intent == "inspect":
                return {"phase": "build"}
            spec = self.workspace / config.SPEC_FILE
            if self.planner:
                run_agent(self.planner, f"Create a concise high-level plan for:\n\n{prompt}\n\nSave it to spec.md.")
            elif not spec.exists() and not self.ctx.settings.get("DESKTOP"):
                spec.write_text(f"# Task\n\n{prompt}\n", encoding="utf-8")
            if spec.exists():
                self.bus.register_artifact("spec", config.SPEC_FILE, "Task specification")
            return {"phase": contract_phase}

        if phase == "propose":
            run_agent(
                self.contract_proposer,
                f"Round {round_num}: inspect workspace/spec and call `submit_contract` "
                "with binary, testable Tier A/B/C acceptance criteria.",
            )
            return {"phase": "review"}

        if phase == "review":
            brief = self.bus.render_handoff_brief(round_num)
            run_agent(
                self.contract_reviewer,
                f"Review Round {round_num} contract:\n{brief}\n\n"
                "Call `review_contract` with verdict='APPROVED' or verdict='NEEDS_REVISION'.",
            )
            verdict = self.bus.load_verdict(round_num)
            if verdict and verdict.is_approved:
                log.info("Structured verdict: APPROVED.")
                return {"phase": "build"}
            if attempt >= 3:
                return {"phase": "finish", "outcome": "completed_needs_human",
                        "reason": "Contract was not approved after three reviews"}
            return {"phase": "revise"}

        if phase == "revise":
            verdict = self.bus.load_verdict(round_num)
            notes = "; ".join(verdict.revision_notes) if verdict else "No structured verdict recorded."
            run_agent(
                self.contract_proposer,
                f"Reviewer requested revisions for round {round_num}: {notes}\n"
                "Update and call `submit_contract` again.",
            )
            return {"phase": "review", "review_attempt": attempt + 1}

        brief = self.bus.render_handoff_brief(round_num)
        feedback_path = self.workspace / config.FEEDBACK_FILE
        if phase == "build":
            task = ""
            if state["agent"] is None:
                if self.plan.intent == "inspect":
                    task = prompt + (
                        "\n\nThe user requested inspection. Use read-only tools and return the findings "
                        "with supporting paths or observations in your final response."
                    )
                else:
                    feedback = feedback_path.read_text(encoding="utf-8") if feedback_path.exists() else ""
                    task = self.profile.format_build_task(prompt, round_num, feedback, state["scores"]) + "\n\n" + brief
            result = run_agent(self.builder, task)
            if self.plan.intent == "inspect":
                report = self.workspace / ".harness" / "inspection.md"
                report.write_text(result, encoding="utf-8")
                log.info("Inspection report: %s", report)
            gate = self.builder.verification
            hard_gates = [gate] if gate is not None else []
            cmd = self.ctx.settings.get("VERIFY_COMMAND", "")
            if cmd and self.plan.intent != "inspect":
                safe_point()
                verification = tools.quick_verify(commands=[cmd])
                hard_gates.append({"name": "configured_command", "passed": verification.endswith(
                    "=== VERDICT: ALL_GATES_PASSED ==="), "evidence": verification})
            if self.evaluator:
                return {"phase": "evaluate", "hard_gates": hard_gates}
            if not hard_gates:
                outcome = "completed_unverified"
            else:
                outcome = ("completed_passed" if all(g["passed"] for g in hard_gates)
                           else "completed_failed_acceptance")
            return {"phase": "finish", "outcome": outcome, "hard_gates": hard_gates}

        if phase != "evaluate":
            raise ValueError(f"Unknown run phase: {phase}")
        feedback_before = state.get("feedback_before")
        if feedback_before is None:
            feedback_before = feedback_path.stat().st_mtime_ns if feedback_path.exists() else 0
            checkpoint.save(feedback_before=feedback_before)
        run_agent(
            self.evaluator,
            f"Evaluation round {round_num}.\n{brief}\n\n"
            f"Runtime verification evidence: {json.dumps(state.get('hard_gates', []), ensure_ascii=False)}\n\n"
            "Test the live app/code thoroughly and call `submit_evaluation`.",
        )
        tools.stop_dev_server()
        threshold = self.profile.pass_threshold()
        report = self.bus.load_eval(round_num)
        score = report.average_score if report and isfinite(report.average_score) else 0.0
        hard_gates = state.get("hard_gates", [])
        passed = compute_eval_verdict(report, hard_gates, threshold)
        log.info("Round %s score: %.1f/10 (threshold=%s, passed=%s)", round_num, score, threshold, passed)
        scores = [*state["scores"], score]
        if passed or round_num >= self.plan.max_rounds:
            outcome = "completed_passed" if passed else "completed_failed_acceptance"
            return {"phase": "finish", "scores": scores, "feedback_before": None, "outcome": outcome}
        return {"phase": contract_phase, "round": round_num + 1, "review_attempt": 1,
                "scores": scores, "feedback_before": None}


# ---------------------------------------------------------------------------
# CLI Entry Point
# ---------------------------------------------------------------------------

# Historical integrations import this name. Both names use the current runtime.
HarnessV2 = HarnessV3

def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Harness v2 — Adaptive Coding Agent Runtime")
    p.add_argument("prompt", nargs="*", help="Task instruction")
    p.add_argument("--mode", choices=["auto", "fast", "balanced", "thorough"], default=config.HARNESS_MODE)
    p.add_argument("--profile", default=None, help="Explicit profile override (e.g. fast-coder, app-builder, terminal, swe-bench)")
    action = p.add_mutually_exclusive_group()
    action.add_argument("--resume", metavar="DIR", help="Start a new task in an existing workspace")
    action.add_argument("--continue-run", metavar="DIR", help="Continue an unfinished task from its checkpoint")
    action.add_argument("--run-status", metavar="DIR", help="Show the saved progress of a workspace run")
    action.add_argument("--trace-inspect", metavar="DIR", help="Print local spans, slowest spans and first error")
    action.add_argument("--submit", metavar="PRIORITY", type=int, help="Submit a task to --queue; higher integers run first")
    action.add_argument("--work-queue", action="store_true", help="Run available jobs in --queue")
    action.add_argument("--queue-status", action="store_true", help="List jobs in --queue")
    action.add_argument("--serve", action="store_true", help="Launch interactive Cursor/Copilot-style Web UI on fixed loopback 127.0.0.1")
    p.add_argument("--port", type=int, default=config.HARNESS_UI_PORT, help=f"Fixed loopback port for --serve (default {config.HARNESS_UI_PORT})")
    p.add_argument("--queue", metavar="DIR", help="Persistent queue directory")
    p.add_argument("--explain-intent", action="store_true", help="Print intent and routing as JSON without running a task")
    p.add_argument("--list-profiles", action="store_true")
    p.add_argument("--set-pref", metavar="KEY=VALUE", help="Persist a preference entry (e.g. pkg_manager=pnpm)")
    p.add_argument("--scope", choices=["user", "repo", "episodic"], default="user")
    p.add_argument("--show-memory", action="store_true", help="Display active & proposed preferences/memories")
    p.add_argument("--approve-memory", action="store_true", help="Promote all proposed memories to active")
    p.add_argument("--clarify", action="store_true", help="Confirm key assumptions interactively before running")
    p.add_argument("--interactive", action="store_true", help="Prompt before high-risk shell commands")
    p.add_argument("--disable-planner", action="store_true", help="Ablation switch: skip planner")
    p.add_argument("--disable-contract", action="store_true", help="Ablation switch: skip contract negotiation")
    p.add_argument("--disable-evaluator", action="store_true", help="Ablation switch: skip external evaluator")
    p.add_argument("--disable-anxiety", action="store_true", help="Ablation switch: disable regex anxiety trigger")
    p.add_argument("--disable-masking", action="store_true", help="Ablation switch: disable observation masking")
    p.add_argument("--max-cost", type=float, default=None, help="Mid-run USD cost circuit breaker")
    p.add_argument("--max-tokens", type=int, default=None, help="Mid-run total token limit")
    p.add_argument("--max-iterations", type=int, default=None, help="Max agent LLM iterations per session (0 = unlimited)")
    p.add_argument("--verbose", "-v", action="store_true")
    return p


def _runtime_settings() -> dict:
    return {
        name: getattr(config, name)
        for name in ("MODEL", "ENABLE_ANXIETY_DETECTION", "ENABLE_OBSERVATION_MASKING",
                     "ENABLE_PLANNER", "ENABLE_CONTRACT", "ENABLE_EVALUATOR",
                     "INTERACTIVE_APPROVAL", "MAX_COST_USD", "MAX_TOTAL_TOKENS",
                     "MAX_AGENT_ITERATIONS", "VERIFY_COMMAND")
    }


def _apply_runtime_settings(settings: dict) -> None:
    for name in _runtime_settings().keys() & settings.keys():
        setattr(config, name, settings[name])


def _apply_options(args) -> None:
    for name, enabled in (
        ("ENABLE_PLANNER", args.disable_planner),
        ("ENABLE_CONTRACT", args.disable_contract),
        ("ENABLE_EVALUATOR", args.disable_evaluator),
        ("ENABLE_ANXIETY_DETECTION", args.disable_anxiety),
        ("ENABLE_OBSERVATION_MASKING", args.disable_masking),
    ):
        if enabled:
            setattr(config, name, False)
    if args.interactive:
        config.INTERACTIVE_APPROVAL = True
    if args.max_cost is not None:
        config.MAX_COST_USD = args.max_cost
    if args.max_tokens is not None:
        config.MAX_TOTAL_TOKENS = args.max_tokens
    if args.max_iterations is not None:
        config.MAX_AGENT_ITERATIONS = args.max_iterations


def _execute_task(workspace, prompt: str, plan: ExecutionPlan, *, resume=False, should_preempt=None) -> None:
    if not config.API_KEY:
        raise ValueError("Set OPENAI_API_KEY in .env or environment.")
    harness = HarnessV2(get_profile(plan.profile_name), plan, workspace)
    harness.run(prompt, continue_run=resume, should_preempt=should_preempt)


def _cli() -> int:
    from logger import setup_logging

    parser = _build_parser()
    args = parser.parse_args()
    setup_logging(verbose=args.verbose)
    if args.trace_inspect:
        print(json.dumps(inspect_trace(Path(args.trace_inspect).resolve()), ensure_ascii=False, indent=2))
        return 0

    if args.list_profiles:
        print("Available profiles:\n")
        for p in list_profiles():
            print(f"  {p['name']:15s} {p['description']}")
        return 0

    if args.serve:
        from server import run_server

        run_server(port=args.port)
        return 0

    queue_operation = args.submit is not None or args.work_queue or args.queue_status
    if bool(args.queue) != queue_operation:
        parser.error("--queue DIR requires one of --submit, --work-queue, or --queue-status")
    if args.prompt and (args.continue_run or args.run_status or args.work_queue or args.queue_status):
        parser.error("This operation takes its prompt from saved state.")
    if args.submit is not None and not args.prompt:
        parser.error("--submit requires a task prompt")
    if args.explain_intent:
        if not args.prompt or (queue_operation or args.continue_run or args.run_status):
            parser.error("--explain-intent requires a task prompt and optionally --resume DIR")
        _apply_options(args)
        plan = route_task(" ".join(args.prompt), args.mode, args.profile, bool(args.resume))
        print(json.dumps(asdict(plan), ensure_ascii=False, indent=2))
        return 0
    queue = TaskQueue(args.queue) if queue_operation else None

    if args.queue_status:
        for job, status in queue.entries():
            print(f"{job.id}  priority={job.priority}  {status:14}  {queue.workspace(job)}")
        return 0

    if args.work_queue:
        def run_job(job, should_preempt):
            state = queue.state(job)
            _apply_runtime_settings(state["settings"] if state else job.settings)
            _execute_task(
                queue.workspace(job), job.prompt, ExecutionPlan(**job.plan),
                resume=bool(state), should_preempt=should_preempt,
            )

        return queue.drain(run_job)

    if args.continue_run or args.run_status:
        workspace = Path(args.continue_run or args.run_status).resolve()
        checkpoint = RunCheckpoint(workspace)
        state = checkpoint.load()
        if not state:
            raise ValueError(f"No checkpoint at {checkpoint.path}")
        if args.run_status:
            agent = state["agent"] or {}
            print(f"{state['run_id']}  {state['status']}  phase={state['phase']}  "
                  f"round={state['round']}  agent_step={agent.get('step', 0)}  {workspace}")
            if state["reason"]:
                print(state["reason"])
            return 0
        _apply_runtime_settings(state["settings"])
        _apply_options(args)
        _execute_task(workspace, state["prompt"], ExecutionPlan(**state["plan"]), resume=True)
        return 0

    base_workspace = Path(args.resume or config.WORKSPACE).resolve()

    if args.set_pref or args.approve_memory or args.show_memory:
        store = MemoryStore(base_workspace)

    if args.set_pref:
        if "=" not in args.set_pref:
            print("Error: --set-pref must be KEY=VALUE")
            return 1
        k, _, v = args.set_pref.partition("=")
        entry = store.set_entry(k, v, scope=args.scope, status="active", source="cli")
        print(f"Saved [{entry.scope}] preference: {entry.key} = {entry.value}")
        if not args.prompt:
            return 0

    if args.approve_memory:
        n = store.approve_all_proposed()
        print(f"Promoted {n} proposed memory rule(s) to active.")
        if not args.prompt:
            return 0

    if args.show_memory:
        all_mem = store.list_all(include_proposed=True)
        for sc, entries in all_mem.items():
            print(f"\n[{sc.upper()}] ({len(entries)} entries)")
            for e in entries:
                globs = f" globs={e.path_globs}" if e.path_globs else ""
                print(f"  - ({e.status}, conf={e.confidence:.2f}) {e.key}: {e.value}{globs}")
        return 0

    if not args.prompt:
        parser.error("Provide a task prompt or an operation.")

    _apply_options(args)
    user_prompt = " ".join(args.prompt)
    plan = route_task(
        user_prompt,
        requested_mode=args.mode,
        profile_override=args.profile,
        resuming_existing=bool(args.resume),
    )
    profile = get_profile(plan.profile_name)

    if args.clarify:
        print(f"\n[PREFLIGHT CLARIFICATION]\nMode: {plan.mode} ({plan.reason})\nProfile: {profile.name()}")
        extra = input("Add any extra constraints/preferences (or Enter to proceed): ").strip()
        if extra:
            user_prompt = f"{user_prompt}\n\nAdditional user constraints:\n{extra}"
            plan = route_task(user_prompt, args.mode, args.profile, bool(args.resume))

    if queue:
        job = queue.submit(user_prompt, args.submit, asdict(plan), _runtime_settings())
        print(f"Queued {job.id}  priority={job.priority}  {queue.workspace(job)}")
        return 0

    workspace = base_workspace
    if not args.resume and not os.environ.get("HARNESS_FLAT_WORKSPACE"):
        slug = re.sub(r"[^a-z0-9]+", "-", user_prompt.lower().strip())[:40].strip("-") or "task"
        ts = datetime.now().strftime("%Y%m%d-%H%M%S")
        workspace = workspace / f"{ts}_{slug}_{uuid4().hex[:8]}"
    _execute_task(workspace, user_prompt, plan)
    return 0


def main() -> None:
    def interrupt(signum, _frame):
        raise KeyboardInterrupt(signal.Signals(signum).name)

    signal.signal(signal.SIGTERM, interrupt)
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, interrupt)
    try:
        status = _cli()
    except KeyboardInterrupt:
        status = 130
    except RunPaused as exc:
        log.warning("%s", exc)
        status = 2
    except (OSError, RuntimeError, ValueError) as exc:
        log.error("%s", exc)
        status = 1
    sys.exit(status)


if __name__ == "__main__":
    main()
