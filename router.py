"""
Dynamic complexity router + Bitter-Lesson component ablation switches.

Replaces one-size-fits-all heavy 5-agent serial ceremony (32-54 min) with
adaptive routing:
  - fast:     single tight-inner-loop coder (vertical slice first + self-verify, target 5-10 min)
  - balanced: lightweight plan + tight-loop builder + 1 strict evaluator round (no contract ceremony)
  - thorough: full Plan -> Structured Contract -> Build -> Evaluate loop for complex/high-risk systems
  - auto:     inspects prompt complexity & workspace state to pick the leanest sufficient mode
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

import config
from run_context import setting
from intent import recognize_intent


ModeType = Literal["auto", "fast", "balanced", "thorough"]


@dataclass
class ExecutionPlan:
    mode: Literal["fast", "balanced", "thorough"]
    profile_name: str
    use_planner: bool
    use_contract: bool
    use_evaluator: bool
    max_rounds: int
    inner_loop_verify: bool
    reason: str
    intent: str = ""
    intent_evidence: str = ""
    scope: str = ""


def route_task(
    user_prompt: str,
    requested_mode: ModeType = "auto",
    profile_override: str | None = None,
    resuming_existing: bool = False,
) -> ExecutionPlan:
    """Choose the leanest execution topology that still guarantees verification quality."""
    intent = recognize_intent(user_prompt, existing=resuming_existing)

    if requested_mode == "auto":
        if intent.category == "inspect":
            chosen = "fast"
            reason = "read-only inspection; report findings in a single agent run"
        elif profile_override in ("terminal", "reasoning"):
            chosen: Literal["fast", "balanced", "thorough"] = "fast"
            reason = f"profile '{profile_override}' is well-specified; skip heavy ceremony"
        elif intent.scope == "high":
            chosen = "thorough"
            reason = "multi-subsystem / high-scope prompt detected; enable structured contract + QA loop"
        elif intent.scope == "small":
            chosen = "fast"
            reason = "compact, well-bounded prompt; single tight-loop agent avoids 30m+ serial ceremony"
        else:
            chosen = "balanced"
            reason = "medium scope; lightweight plan + inner verification + single independent QA pass"
    else:
        chosen = requested_mode  # type: ignore[assignment]
        reason = f"explicitly requested --mode {requested_mode}"

    default_profile = "reasoning" if intent.category == "explain" else None
    if chosen == "fast":
        plan = ExecutionPlan(
            mode="fast",
            profile_name=profile_override or default_profile or "fast-coder",
            use_planner=False,
            use_contract=False,
            use_evaluator=False,
            max_rounds=1,
            inner_loop_verify=True,
            reason=reason,
        )
    elif chosen == "balanced":
        plan = ExecutionPlan(
            mode="balanced",
            profile_name=profile_override or default_profile or "app-builder",
            use_planner=True,
            use_contract=False,
            use_evaluator=True,
            max_rounds=2,
            inner_loop_verify=True,
            reason=reason,
        )
    else:
        plan = ExecutionPlan(
            mode="thorough",
            profile_name=profile_override or default_profile or "app-builder",
            use_planner=True,
            use_contract=True,
            use_evaluator=True,
            max_rounds=config.MAX_HARNESS_ROUNDS,
            inner_loop_verify=True,
            reason=reason,
        )

    # Apply Bitter-Lesson ablation flags from config / CLI
    if not setting("ENABLE_PLANNER"):
        plan.use_planner = False
    if not setting("ENABLE_CONTRACT"):
        plan.use_contract = False
    if not setting("ENABLE_EVALUATOR"):
        plan.use_evaluator = False
    if intent.category == "inspect":
        plan.use_planner = plan.use_contract = plan.use_evaluator = plan.inner_loop_verify = False

    plan.intent = intent.category
    plan.intent_evidence = intent.evidence
    plan.scope = intent.scope
    return plan
