"""
App Builder profile (v2) — wired to structured protocol tools + inner-loop quick_verify.
"""
from __future__ import annotations

import prompts
import tools
from profiles.base import AgentConfig, BaseProfile


class AppBuilderProfile(BaseProfile):
    def name(self) -> str:
        return "app-builder"

    def description(self) -> str:
        return "Structured Plan -> Contract -> Build -> Evaluate loop with Playwright & typed handoffs"

    def planner(self) -> AgentConfig:
        return AgentConfig(system_prompt=prompts.PLANNER_SYSTEM)

    def builder(self) -> AgentConfig:
        return AgentConfig(
            system_prompt=(
                prompts.BUILDER_SYSTEM
                + "\n\n[v2 Upgrade] Prefer `edit_file` for surgical edits, `grep_code` for search, "
                "and run `quick_verify` (with DOM selector assertion for web apps) BEFORE handing off to QA."
            ),
            extra_tool_schemas=tools.VERIFY_TOOL_SCHEMAS,
        )

    def evaluator(self) -> AgentConfig:
        return AgentConfig(
            system_prompt=(
                prompts.EVALUATOR_SYSTEM
                + "\n\n[v2 Upgrade] You MUST call `submit_evaluation` with structured scores, "
                "per-AC pass/fail results, blocking bugs, and recommendation ('PASS'|'REFINE'|'PIVOT')."
            ),
            extra_tool_schemas=tools.BROWSER_TOOL_SCHEMAS + tools.PROTOCOL_EVAL_SCHEMAS,
        )

    def contract_proposer(self) -> AgentConfig:
        return AgentConfig(
            system_prompt=(
                prompts.CONTRACT_BUILDER_SYSTEM
                + "\n\n[v2 Upgrade] You MUST call `submit_contract` with structured criteria (tier A/B/C)."
            ),
            extra_tool_schemas=tools.PROTOCOL_CONTRACT_SCHEMAS[:1],
        )

    def contract_reviewer(self) -> AgentConfig:
        return AgentConfig(
            system_prompt=(
                prompts.CONTRACT_REVIEWER_SYSTEM
                + "\n\n[v2 Upgrade] You MUST call `review_contract` with strict verdict "
                "'APPROVED' or 'NEEDS_REVISION' (never rely on free-text keywords)."
            ),
            extra_tool_schemas=tools.PROTOCOL_CONTRACT_SCHEMAS[1:],
        )
