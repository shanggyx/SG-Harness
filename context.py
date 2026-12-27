"""
Cache-Aware Context Lifecycle Engine (Harness v2).

Upgrades v1's naive message-count summarization with a 3-stage hierarchy:
  Stage 1 (Zero-LLM, Reversible): Observation Masking / Tool Result Clearing
      - Moves bulky old tool outputs (> OBSERVATION_MASK_CHARS) outside the window
        to `.harness/observations/obs_XXXX.txt` and replaces them with a 1-line
        recoverable pointer (`read_observation("obs_XXXX")`).
      - Cuts 40-70% of context bloat WITHOUT calling an LLM or losing line numbers.
  Stage 2 (Token-Budget & Pinned-Aware Compaction):
      - Keeps pinned prefix messages (system + preferences + active contract/AC)
        strictly intact to maximize Prompt Prefix Cache stability.
      - Keeps recent turns by TOKEN BUDGET (not raw message count) so one giant
        file dump never evicts critical recent errors.
  Stage 3 (Reset with Checkpoint + Git Grounding):
      - Writes structured 5-section `progress.md` + `git diff --stat` and starts
        a clean slate when tokens exceed RESET_THRESHOLD or anxiety triggers.
"""
from __future__ import annotations

import hashlib
import json
from functools import lru_cache
import logging
import re
import subprocess
from pathlib import Path

import tiktoken

import config
from checkpoint import RunPaused
from telemetry import BudgetExceededError

log = logging.getLogger("harness")

# ---------------------------------------------------------------------------
# Token counting & Prefix Cache stability fingerprint
# ---------------------------------------------------------------------------

_encoder = None


def _get_encoder():
    global _encoder
    if _encoder is None:
        try:
            _encoder = tiktoken.encoding_for_model(config.MODEL)
        except Exception:
            _encoder = tiktoken.get_encoding("cl100k_base")
    return _encoder


@lru_cache(maxsize=1024)
def _encoded_size(enc, text: str) -> int:
    return len(enc.encode(text, disallowed_special=()))


def token_size(enc, text: str) -> int:
    # Bound retained memory even for untrusted, very large tool outputs.
    count = _encoded_size if len(text) <= 8192 else _encoded_size.__wrapped__
    return count(enc, text)


def message_tokens(msg: dict) -> int:
    """Estimate token count for a single message including tool_calls arguments."""
    enc = _get_encoder()
    content = msg.get("content") or ""
    if isinstance(content, list):
        content = " ".join(
            block.get("text", "") for block in content if isinstance(block, dict)
        )
    total = token_size(enc, str(content)) + 4
    for tc in msg.get("tool_calls", []):
        fn = tc.get("function", {})
        total += token_size(enc, str(fn.get("name", "")))
        total += token_size(enc, str(fn.get("arguments", "")))
    return total


def count_tokens(messages: list[dict]) -> int:
    return sum(message_tokens(m) for m in messages)


def compute_prefix_fingerprint(messages: list[dict], prefix_len: int = 3) -> str:
    """Hash the leading messages to detect whether Prompt Prefix Caching was invalidated."""
    # Use delimited messages, including tool arguments, IDs and multimodal data.
    # Account for equivalent dictionaries constructed in different key orders.
    prefix = json.dumps(messages[:prefix_len], sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(prefix.encode("utf-8")).hexdigest()[:16]


def common_prefix_ratio(previous: list[dict], current: list[dict]) -> float:
    """Token-weighted stability of the previous sent message prefix."""
    total = count_tokens(previous)
    if not total:
        return 1.0
    unchanged = 0
    for before, after in zip(previous, current):
        if before != after:
            break
        unchanged += message_tokens(before)
    return unchanged / total


def batch_mask_observations(messages: list[dict], workspace: Path, high: int, low: int):
    if count_tokens(messages) < high:
        return messages, 0
    return mask_old_observations(messages, workspace, target_tokens=low)


# ---------------------------------------------------------------------------
# Stage 1: Zero-LLM Reversible Observation Masking (Tool Result Clearing)
# ---------------------------------------------------------------------------

_MASK_MARKER = "[cleared observation "


def mask_old_observations(
    messages: list[dict],
    workspace: str | Path | None = None,
    window: int | None = None,
    min_chars: int | None = None,
    target_tokens: int | None = None,
) -> tuple[list[dict], int]:
    """
    Replace bulky tool outputs older than the last `window` tool messages with a
    1-line recoverable pointer saved under `.harness/observations/`.

    Returns (new_messages, masked_count).
    """
    win = window if window is not None else config.OBSERVATION_WINDOW
    threshold = min_chars if min_chars is not None else config.OBSERVATION_MASK_CHARS
    ws = Path(workspace or config.WORKSPACE).resolve()
    obs_dir = ws / ".harness" / "observations"

    # Locate all tool message indices
    tool_indices = [i for i, m in enumerate(messages) if m.get("role") == "tool"]
    if len(tool_indices) <= win:
        return messages, 0

    candidates = set(tool_indices[:-win]) if win > 0 else set(tool_indices)
    # Build lookup from tool_call_id -> function name for informative placeholders
    call_names: dict[str, str] = {}
    for m in messages:
        for tc in m.get("tool_calls", []):
            cid = tc.get("id")
            if cid:
                call_names[cid] = tc.get("function", {}).get("name", "tool")

    masked_count = 0
    new_messages: list[dict] = []
    remaining = count_tokens(messages) if target_tokens is not None else None

    for idx, msg in enumerate(messages):
        if idx in candidates and (remaining is None or remaining > target_tokens):
            content = str(msg.get("content") or "")
            if len(content) >= threshold and not content.startswith(_MASK_MARKER):
                obs_dir.mkdir(parents=True, exist_ok=True)
                obs_id = "obs_" + hashlib.sha256(content.encode("utf-8")).hexdigest()[:24]
                (obs_dir / f"{obs_id}.txt").write_text(content, encoding="utf-8")

                fn_name = call_names.get(msg.get("tool_call_id", ""), "tool")
                first_line = content.splitlines()[0][:120] if content.splitlines() else ""
                placeholder = (
                    f"[cleared observation {obs_id}: {fn_name} returned {len(content)} chars; "
                    f"preview={first_line!r}; call read_observation(\"{obs_id}\") if needed]"
                )
                copied = dict(msg)
                copied["content"] = placeholder
                if remaining is not None:
                    remaining -= message_tokens(msg) - message_tokens(copied)
                new_messages.append(copied)
                masked_count += 1
                continue
        new_messages.append(msg)

    if masked_count:
        log.info(f"Masked {masked_count} old bulky tool observations (zero-LLM reversible clearing).")
    return new_messages, masked_count


# ---------------------------------------------------------------------------
# Context anxiety detection
# ---------------------------------------------------------------------------

_ANXIETY_PATTERNS = [
    r"(?i)let me wrap up",
    r"(?i)i('ll| will) finalize",
    r"(?i)that should be (enough|sufficient)",
    r"(?i)i('ll| will) stop here",
    r"(?i)due to (context |token )?limit",
    r"(?i)running (low on|out of) (context|space|tokens)",
    r"(?i)to (save|conserve) (context|space|tokens)",
    r"(?i)i('ve| have) covered the (main|key|essential)",
    r"(?i)in the interest of (time|space|brevity)",
    r"(到此为止|先总结一下|先收尾)",
    r"(受限于|考虑到).{0,10}(上下文|篇幅|令牌)",
]


def detect_anxiety(messages: list[dict], *, enabled: bool | None = None, verified: bool = False) -> bool:
    if verified or not (config.ENABLE_ANXIETY_DETECTION if enabled is None else enabled):
        return False
    recent_texts = []
    for msg in reversed(messages[-10:]):
        if msg.get("role") == "assistant" and msg.get("content"):
            recent_texts.append(msg["content"])
        if len(recent_texts) >= 3:
            break

    combined = " ".join(recent_texts)
    matches = sum(1 for p in _ANXIETY_PATTERNS if re.search(p, combined))
    if matches >= 2:
        log.warning(f"Context anxiety detected ({matches} signals found)")
        return True
    return False


# ---------------------------------------------------------------------------
# Stage 2: Token-Budget & Pinned-Aware Compaction
# ---------------------------------------------------------------------------

def _safe_llm_call(llm_call, messages: list[dict], fallback: str) -> str:
    try:
        return llm_call(messages) or fallback
    except (RunPaused, BudgetExceededError):
        raise
    except Exception as e:
        log.warning(f"Summarizer LLM call failed ({e}); using truncation fallback")
        return fallback


def compact_messages(messages: list[dict], llm_call, role: str = "default") -> list[dict]:
    """
    Token-budget & pinned-aware compaction:
      1. Preserves all leading pinned messages (system prompt + pinned user/contract msgs)
      2. Keeps trailing messages up to a role-specific TOKEN BUDGET (not raw msg count),
         never splitting an assistant tool_call from its corresponding tool results.
      3. Summarizes only the middle cold history into a single compact block.
    """
    if not messages:
        return messages

    # Keep leading system + pinned messages untouched
    pinned_end = 0
    for i, m in enumerate(messages):
        if m.get("role") == "system" or m.get("pinned") is True:
            pinned_end = i + 1
        else:
            break

    pinned = messages[:pinned_end]
    rest = messages[pinned_end:]
    if len(rest) <= 4:
        return messages

    retention = {"evaluator": 0.50, "builder": 0.25, "fast_coder": 0.25}.get(role, 0.30)
    rest_tokens = sum(message_tokens(m) for m in rest)
    keep_token_budget = max(2000, int(rest_tokens * retention))

    # Walk backwards accumulating tokens for the active Working Set
    kept_tokens = 0
    split_idx = len(rest)
    for i in range(len(rest) - 1, -1, -1):
        t = message_tokens(rest[i])
        if kept_tokens + t > keep_token_budget and (len(rest) - i) >= 4:
            split_idx = i + 1
            break
        kept_tokens += t
        split_idx = i

    # Keep a recent tool exchange atomic. Dropping every result up to the next
    # ordinary turn can otherwise leave no recent messages at all, especially
    # when several tools completed together and the summarizer is offline.
    if split_idx < len(rest) and rest[split_idx].get("role") == "tool":
        start = end = split_idx
        while start and rest[start - 1].get("role") == "tool":
            start -= 1
        while end < len(rest) and rest[end].get("role") == "tool":
            end += 1
        owner = rest[start - 1] if start else {}
        expected = {call.get("id") for call in owner.get("tool_calls") or []}
        results = {m.get("tool_call_id") for m in rest[start:end]}
        complete = (owner.get("role") == "assistant" and None not in expected
                    and results == expected and len(results) == end - start)
        # Older groups may still be summarized whole to respect the budget.
        split_idx = start - 1 if complete and len(rest) - end < 3 else end

    old = rest[:split_idx]
    recent = rest[split_idx:]
    if not old:
        return messages

    old_text = _messages_to_text(old)[:100_000]

    if role == "evaluator":
        summarize_instruction = (
            "Summarize this QA log. Preserve all scores, failing acceptance criteria IDs, "
            "reproduction steps, and cross-round deltas."
        )
    elif role in ("builder", "fast_coder"):
        summarize_instruction = (
            "Summarize this coding log. Preserve exact file paths created/modified, "
            "architectural decisions, passing/failing verification commands, and latest errors. "
            "Discard resolved intermediate trial-and-error."
        )
    else:
        summarize_instruction = (
            "Summarize this agent log. Preserve key decisions, file paths, progress, and open errors."
        )

    summary = _safe_llm_call(
        llm_call,
        [
            {"role": "system", "content": f"You are a concise technical summarizer. {summarize_instruction}"},
            {"role": "user", "content": old_text},
        ],
        fallback=old_text[:8000],
    )

    summary_msg = {
        "role": "user",
        "content": f"[COMPACTED CONTEXT — summary of {len(old)} earlier messages]\n{summary}",
    }
    return pinned + [summary_msg] + recent


# ---------------------------------------------------------------------------
# Stage 3: Reset (checkpoint + git grounding)
# ---------------------------------------------------------------------------

def create_checkpoint(messages: list[dict], llm_call, workspace=None) -> str:
    text = _messages_to_text(messages)[:100_000]
    checkpoint = _safe_llm_call(
        llm_call,
        [
            {
                "role": "system",
                "content": (
                    "You are creating a handoff document for the next agent session. "
                    "The next session starts with a COMPLETELY EMPTY context window.\n\n"
                    "Structure the handoff as:\n"
                    "## Completed Work\n(files built & verified)\n"
                    "## Current State\n(what passes, what fails right now)\n"
                    "## Next Steps\n(ordered, concrete actions)\n"
                    "## Key Decisions & Rationale\n(architectural choices & constraints)\n"
                    "## Known Issues\n(open bugs, exact error messages)\n\n"
                    "Be specific with file paths, symbol names, and error messages."
                ),
            },
            {"role": "user", "content": text},
        ],
        fallback="## Current State\n(automatic fallback — summarizer failed)\n\n" + text[-6000:],
    )

    progress_path = Path(workspace or config.WORKSPACE) / config.PROGRESS_FILE
    progress_path.write_text(checkpoint, encoding="utf-8")
    log.info(f"Checkpoint written to {config.PROGRESS_FILE}")
    return checkpoint


def restore_from_checkpoint(checkpoint: str, system_prompt: str, workspace=None) -> list[dict]:
    git_context = ""
    try:
        result = subprocess.run(
            "git diff --stat HEAD~5 2>/dev/null || git log --oneline -5 2>/dev/null",
            shell=True,
            cwd=workspace or config.WORKSPACE,
            capture_output=True,
            text=True,
            timeout=10,
        )
        if result.stdout.strip():
            git_context = f"\n\nRecent code changes:\n```\n{result.stdout.strip()[:2000]}\n```"
    except Exception:
        pass

    return [
        {"role": "system", "content": system_prompt},
        {
            "role": "user",
            "pinned": True,
            "content": (
                "You are resuming an in-progress project after a context reset.\n\n"
                "Handoff document from the previous session:\n\n"
                + checkpoint
                + git_context
                + "\n\nContinue from where the previous session left off. Do NOT redo completed work."
            ),
        },
    ]


def _messages_to_text(messages: list[dict]) -> str:
    parts = []
    for msg in messages:
        role = msg.get("role", "?")
        content = msg.get("content") or ""
        if isinstance(content, list):
            content = " ".join(
                block.get("text", "") for block in content if isinstance(block, dict)
            )
        if content:
            parts.append(f"[{role}] {content[:3000]}")
        for tc in msg.get("tool_calls", []):
            fn = tc.get("function", {})
            parts.append(f"[tool_call] {fn.get('name', '?')}({fn.get('arguments', '')[:500]})")
    return "\n".join(parts)
