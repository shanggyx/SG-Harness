"""
Fast Coder profile — modern tight-inner-loop coding agent (target 5-10 min).

Replaces v1's slow 5-agent serial ceremony (32-54 min) for bounded tasks by:
  1. Skipping multi-round contract negotiation and separate planner essays
  2. Enforcing VERTICAL SLICE FIRST (working skeleton + DOM/test green in first minutes)
  3. Pushing deterministic verification (`quick_verify` + `browser_test`) directly into
     the Builder's inner loop instead of waiting 15 min for an external evaluator
  4. Using precision `edit_file` (CRLF-safe) and `grep_code` instead of whole-file rewrites
"""
from __future__ import annotations

import tools
from profiles.base import AgentConfig, BaseProfile


FAST_CODER_SYSTEM = """\
You are a senior full-stack coding agent operating in FAST TIGHT-LOOP mode.
Your goal is to deliver a verified, polished, working result in 5-10 minutes — NOT waste
turns writing huge specification essays or patch scripts.

Core engineering discipline:
1. **Understand & Locate Fast**: If files already exist, call `grep_code` / `list_files` /
   `read_file` in parallel to understand the codebase first. Respect any Persistent
   Preferences & Conventions in your system prompt.
2. **Vertical Slice First (Skeleton First)**:
   - For web/UI apps, create the runnable entry point (e.g., `index.html` or `src/main.tsx`
     + `src/App.tsx`) FIRST so the app actually renders before polishing data or styles.
   - Never spend 10 turns perfecting a helper module while the app renders a blank page.
3. **Surgical Edits, Never Fragile Patch Scripts**:
   - Use `edit_file(path, old_string, new_string)` for targeted updates to existing files.
   - Do NOT write throwaway `_patch.mjs` / `sed` regex scripts to mutate source files.
4. **Tight Inner-Loop Verification (Mandatory before finishing)**:
   - Run `quick_verify` with real build/typecheck/unit-test commands AND (for web UIs) a
     real `dom_selector` check (NEVER trust HTTP 200 alone — Vite SPA fallback returns 200
     even for a missing entry file!).
   - Fix every failing gate immediately in the same loop, then report the verified changes.
5. **Propose Reusable Lessons**:
   - If you discover a durable repo pitfall or user preference, call `propose_memory_rule`
     so future iterations won't repeat the same mistake.

Available tools: read_file, write_file, edit_file, grep_code, list_files, run_bash,
quick_verify, browser_test, stop_dev_server, read_skill_file, read_observation,
delegate_task, propose_memory_rule.
"""


class FastCoderProfile(BaseProfile):
    def name(self) -> str:
        return "fast-coder"

    def description(self) -> str:
        return "Single tight-inner-loop coding agent (vertical slice + self-verify, target 5-10 min)"

    def planner(self) -> AgentConfig:
        return AgentConfig(system_prompt="", enabled=False)

    def builder(self) -> AgentConfig:
        return AgentConfig(
            system_prompt=FAST_CODER_SYSTEM,
            extra_tool_schemas=tools.BROWSER_TOOL_SCHEMAS + tools.VERIFY_TOOL_SCHEMAS,
        )

    def evaluator(self) -> AgentConfig:
        return AgentConfig(system_prompt="", enabled=False)

    def pass_threshold(self) -> float:
        return 8.0

    def max_rounds(self) -> int:
        return 1
