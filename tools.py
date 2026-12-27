"""
Tool definitions and execution for Harness v2 agents.

Upgrades over v1:
  1. `edit_file`: surgical search-and-replace with CRLF/LF normalization, line-ending
     preservation, and LOUD failure on missing/ambiguous matches (eliminates silent
     patch-script failures and cuts output tokens 5-10x vs whole-file rewrites)
  2. `grep_code`: fast regex code search across workspace (essential for Brownfield repos)
  3. `read_observation`: reversible inspection of masked tool observations
  4. `quick_verify`: deterministic inner-loop gate (build/lint/test + optional Playwright
     DOM selector count assertion — never trusts Vite HTTP 200 alone)
  5. Structured control-plane tools (`submit_contract`, `review_contract`,
     `submit_evaluation`, `propose_memory_rule`)
  6. `READ_ONLY_TOOLS` classification for safe parallel execution in `agents.py`
  7. `SafetyPolicy` guard for high-risk shell commands + battle-tested process-tree kill
"""
from __future__ import annotations

from dataclasses import dataclass
from threading import RLock
import fnmatch
import json
import os
import re
import socket
import subprocess
import tempfile
import time
from pathlib import Path

import config
from checkpoint import RunPaused
from run_context import active_run, setting, workspace_path
from telemetry import BudgetExceededError
from tracing import span
import ports
from memory import MemoryStore
from protocol import (
    AcceptanceCriterion,
    ACResult,
    ContractProposal,
    ContractVerdict,
    EvalReport,
    MessageBus,
)

IS_WINDOWS = os.name == "nt"
if IS_WINDOWS:
    from windows_process import WindowsJobProcess as WorkspaceProcess
else:
    WorkspaceProcess = subprocess.Popen

# Checking availability shouldn't import the entire browser automation stack
# on startup. Only a DOM check or browser task needs its synchronous API.
from importlib.util import find_spec
HAS_PLAYWRIGHT = find_spec("playwright") is not None


# Safe read-only tools that `agents.py` may execute concurrently in a ThreadPool
READ_ONLY_TOOLS = frozenset({
    "read_file",
    "read_skill_file",
    "read_observation",
    "list_files",
    "grep_code",
})


# ---------------------------------------------------------------------------
# Path isolation & Safety Policy
# ---------------------------------------------------------------------------

def _resolve(path: str) -> Path:
    """Resolve a relative path inside the workspace. Prevent escaping."""
    p = (workspace_path() / path).resolve()
    ws = workspace_path()
    if not p.is_relative_to(ws):
        raise ValueError(f"Path escapes workspace: {path}")
    if active_run.get() and active_run.get().settings.get("DESKTOP"):
        if p.name.lower().startswith(".env") or any(s.lower() in {".git",".harness"} for s in p.relative_to(ws).parts):
            raise ValueError("Private configuration and internal state are excluded from desktop model tools")
    return p


_DANGEROUS_COMMAND_PATTERNS = (
    (r"(?i)\brm\s+-[a-z]*r[a-z]*f\s+(/|~|\$HOME|\*)(?:\s|$|/)", "recursive force delete outside workspace"),
    (r"(?i)\bgit\s+push\s+.*--force\b", "force git push"),
    (r"(?i)\b(del|rmdir)\s+/[sqf]+.*[A-Za-z]:\\", "recursive Windows delete with drive path"),
    (r"(?i)\b(shutdown|reboot|mkfs|dd\s+if=)\b", "destructive system command"),
    (r"(?i)\bcurl\b.*\|\s*(sh|bash)\b", "remote script pipe execution"),
)


def check_command_safety(command: str) -> tuple[bool, str]:
    """Return (is_safe, reason). Blocks high-risk shell commands unless explicitly approved."""
    for pat, desc in _DANGEROUS_COMMAND_PATTERNS:
        if re.search(pat, command):
            return False, f"Blocked dangerous command ({desc}): {command[:120]}"
    return True, ""


# ---------------------------------------------------------------------------
# Process-tree management (Windows/POSIX hang fix preserved from v1)
# ---------------------------------------------------------------------------

def _popen_kwargs() -> dict:
    if IS_WINDOWS:
        return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
    return {"start_new_session": True}


def _kill_tree(proc: subprocess.Popen) -> bool:
    try:
        if IS_WINDOWS:
            # A Microsoft Store execution alias may broker a child outside
            # the Job Object. End the live process tree before losing its root.
            # Keep the job cleanup as well, including for failed tree commands.
            alias = "\\windowsapps\\" in str(proc.args).replace("/", "\\").casefold()
            if alias and proc.poll() is None:
                tool = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/taskkill.exe"
                try:
                    stopped = subprocess.run(
                        [str(tool), "/F", "/T", "/PID", str(proc.pid)],
                        capture_output=True, timeout=4, creationflags=subprocess.CREATE_NO_WINDOW,
                    ).returncode == 0
                except (OSError, subprocess.TimeoutExpired):
                    stopped = False
                proc.terminate_tree()
                return stopped
            if proc.terminate_tree():
                return True
            result = subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True, timeout=3,
            )
            if result.returncode == 0:
                return True
        else:
            import signal
            os.killpg(proc.pid, signal.SIGKILL)
            return True
    except ProcessLookupError:
        return True
    except Exception:
        pass
    try:
        proc.kill()
    except OSError:
        pass
    return False


def _wait_after_kill(proc: subprocess.Popen) -> None:
    try:
        proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass


def _command_env(command):
    # App Execution Aliases can hang under a headless Windows Job. Preserve
    # explicit interpreters and active project environments ahead of aliases.
    if not IS_WINDOWS or not re.match(r'(?i)^\s*python(?:\.exe)?(?:\s|$)',command):
        return None
    import sys
    paths=os.environ.get('PATH','').split(os.pathsep)
    for i,entry in enumerate(paths):
        folder=Path(entry.strip('"'))
        if "windowsapps" in (p.lower() for p in folder.parts):
            candidates=[entry for entry in paths[i+1:] if entry and 'windowsapps' not in entry.lower() and (Path(entry.strip('"'))/'python.exe').is_file()]
            paths.insert(i,candidates[0] if candidates else str(Path(sys.executable).parent))
            return {**os.environ,'PATH':os.pathsep.join(paths)}
        if entry and (folder/'python.exe').is_file():
            break
    return None


def _run_command(command: str, timeout: int) -> tuple[int | None, str, bool]:
    # Files can be read without waiting for EOF from a surviving grandchild.
    with tempfile.TemporaryFile(mode="w+b") as stdout, tempfile.TemporaryFile(mode="w+b") as stderr:
        proc = WorkspaceProcess(
            command, shell=True, cwd=workspace_path(), stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr,
            text=True, env=_command_env(command), **_popen_kwargs(),
        )
        killed = False
        try:
            rc = proc.wait(timeout=timeout)
        except KeyboardInterrupt:
            _kill_tree(proc)
            _wait_after_kill(proc)
            raise
        except subprocess.TimeoutExpired:
            killed = _kill_tree(proc)
            _wait_after_kill(proc)
            rc = None
        finally:
            if IS_WINDOWS:
                proc.close_job()
        stdout.seek(0)
        stderr.seek(0)
        encoding = proc.encoding or "utf-8"
        output = (stdout.read().decode(encoding, errors="replace") + "\n"
                  + stderr.read().decode(encoding, errors="replace")).strip()
        return rc, output.replace("\r\n", "\n").replace("\r", "\n"), killed


# ---------------------------------------------------------------------------
# File, Search & Precision Editing Tools
# ---------------------------------------------------------------------------

def read_file(path: str, offset: int | None = None, limit: int | None = None) -> str:
    p = _resolve(path)
    if not p.exists():
        return f"[error] File not found: {path}"
    content = p.read_text(encoding="utf-8", errors="replace")
    if offset is not None or limit is not None:
        lines = content.splitlines()
        start = max(0, (offset or 1) - 1)
        end = start + limit if limit is not None else len(lines)
        sliced = [f"{i + 1:6d}|{line}" for i, line in enumerate(lines[start:end], start=start)]
        return "\n".join(sliced) or "(empty range)"

    cap = 60_000
    if len(content) > cap:
        total = len(content)
        content = content[:cap] + (
            f"\n\n⚠️ OUTPUT TRUNCATED: showing {cap} of {total} chars. "
            "Pass offset/limit to read specific lines."
        )
    return content


def read_skill_file(path: str) -> str:
    project_root = Path(__file__).parent.resolve()
    p = (project_root / path).resolve()
    skills_dir = (project_root / "skills").resolve()
    if not p.is_relative_to(skills_dir):
        return f"[error] Path must be inside skills/ directory: {path}"
    if not p.exists():
        return f"[error] Skill file not found: {path}"
    return p.read_text(encoding="utf-8", errors="replace")[:60_000]


def read_observation(obs_id: str) -> str:
    """Reversibly inspect a tool output that was masked during context clearing."""
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "", obs_id)
    p = workspace_path() / ".harness" / "observations" / f"{safe_id}.txt"
    if not p.exists():
        return f"[error] Observation not found: {obs_id}"
    return p.read_text(encoding="utf-8", errors="replace")[:60_000]


def write_file(path: str, content: str) -> str:
    if not path or not path.strip():
        return "[error] Empty file path"
    p = _resolve(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")
    return f"Wrote {len(content)} chars to {path}"


def edit_file(path: str, old_string: str, new_string: str, replace_all: bool = False) -> str:
    """
    Surgical search-and-replace editor with CRLF/LF normalization:
      - Normalizes both file content and search string to LF for matching so Windows
        CRLF files never silently fail to match LF search blocks.
      - Preserves the file's original dominant line ending (CRLF vs LF) on write.
      - Fails LOUDLY if `old_string` is missing or matches multiple times (when replace_all=False).
    """
    if not old_string:
        return "[error] old_string must be non-empty"
    if old_string == new_string:
        return "[error] new_string must differ from old_string"

    p = _resolve(path)
    if not p.exists():
        return f"[error] File not found: {path}"

    raw_bytes = p.read_bytes()
    raw_text = raw_bytes.decode("utf-8", errors="replace")
    uses_crlf = "\r\n" in raw_text

    norm_text = raw_text.replace("\r\n", "\n")
    norm_old = old_string.replace("\r\n", "\n")
    norm_new = new_string.replace("\r\n", "\n")

    occurrences = norm_text.count(norm_old)
    if occurrences == 0:
        return (
            f"[error] edit_file failed: old_string not found in {path}. "
            "Read the file first and copy exact surrounding context."
        )
    if occurrences > 1 and not replace_all:
        return (
            f"[error] edit_file failed: old_string matched {occurrences} times in {path}. "
            "Provide more surrounding context to make it unique, or set replace_all=true."
        )

    updated = norm_text.replace(norm_old, norm_new) if replace_all else norm_text.replace(norm_old, norm_new, 1)
    if uses_crlf:
        updated = updated.replace("\n", "\r\n")

    p.write_bytes(updated.encode("utf-8"))
    count = occurrences if replace_all else 1
    eol = "CRLF" if uses_crlf else "LF"
    return f"Edited {path}: replaced {count} occurrence(s) (preserved {eol} line endings)."


_SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", "dist", ".harness"}


def browse_workspace(query: str) -> str:
    """Desktop /files accepts a workspace path or a bare name fragment."""
    target = _resolve(query)
    root = workspace_path()
    if target.is_dir():
        return list_files(query)
    if target.is_file():
        return target.relative_to(root).as_posix()
    if any(c in query for c in "/\\:"):
        return f"[error] Not a directory: {query}"

    needle = query.casefold()
    matches = []
    is_junction = getattr(os.path, "isjunction", lambda path: False)
    for index, (base, dirs, files) in enumerate(os.walk(root)):
        if index >= 3000:
            matches.append("… 仅搜索前 3,000 个目录，请缩小范围")
            break
        parent = Path(base)
        dirs[:] = sorted(d for d in dirs if d not in _SKIP_DIRS
                         and not (parent / d).is_symlink()
                         and not is_junction(parent / d)
                         and (parent / d).resolve().is_relative_to(root))
        for name in dirs + sorted(files):
            if needle not in name.casefold() or name.lower().startswith(".env"):
                continue
            path = parent / name
            if not path.resolve().is_relative_to(root):
                continue
            matches.append(path.relative_to(root).as_posix() + ("/" if name in dirs else ""))
            if len(matches) == 200:
                return "\n".join(matches + ["… 仅显示前 200 项"])
    return "\n".join(matches) or "没有匹配的文件或目录"


def list_files(directory: str = ".") -> str:
    p = _resolve(directory)
    if not p.is_dir():
        return f"[error] Not a directory: {directory}"
    ws = workspace_path()
    entries = []
    for root, dirs, files in os.walk(p):
        dirs[:] = sorted(d for d in dirs if d not in _SKIP_DIRS)
        for fname in sorted(files):
            full = Path(root) / fname
            entries.append(str(full.relative_to(ws)).replace("\\", "/"))
            if len(entries) >= 200:
                break
        if len(entries) >= 200:
            break
    if not entries:
        return "(empty)"
    suffix = "\n...(capped at 200 files; use grep_code for targeted search)" if len(entries) >= 200 else ""
    return "\n".join(entries) + suffix


def grep_code(
    pattern: str,
    directory: str = ".",
    file_glob: str = "*",
    max_matches: int = 50,
    ignore_case: bool = False,
) -> str:
    """Fast regex search across workspace files (skips .git/node_modules/dist)."""
    p = _resolve(directory)
    if not p.exists():
        return f"[error] Path not found: {directory}"
    flags = re.IGNORECASE if ignore_case else 0
    try:
        regex = re.compile(pattern, flags)
    except re.error as e:
        return f"[error] Invalid regex '{pattern}': {e}"

    ws = workspace_path()
    matches: list[str] = []

    def _scan_file(fpath: Path) -> None:
        if len(matches) >= max_matches:
            return
        try:
            if fpath.name.lower().startswith('.env') or not fpath.resolve().is_relative_to(ws) or fpath.stat().st_size > 1_000_000:
                return
            text = fpath.read_text(encoding="utf-8", errors="ignore")
        except Exception:
            return
        rel = str(fpath.relative_to(ws)).replace("\\", "/")
        for lineno, line in enumerate(text.splitlines(), start=1):
            if regex.search(line):
                matches.append(f"{rel}:{lineno}: {line.strip()[:200]}")
                if len(matches) >= max_matches:
                    return

    if p.is_file():
        _scan_file(p)
    else:
        for root, dirs, files in os.walk(p):
            dirs[:] = sorted(d for d in dirs if d not in _SKIP_DIRS)
            for fname in sorted(files):
                if not fnmatch.fnmatch(fname, file_glob):
                    continue
                _scan_file(Path(root) / fname)
                if len(matches) >= max_matches:
                    break
            if len(matches) >= max_matches:
                break

    if not matches:
        return f"(no matches for /{pattern}/)"
    header = f"Found {len(matches)} match(es)" + (" (truncated)" if len(matches) >= max_matches else "")
    return header + ":\n" + "\n".join(matches)


# ---------------------------------------------------------------------------
# Shell execution & Inner-Loop Verification
# ---------------------------------------------------------------------------

_approval_handler = None


def set_approval_handler(handler) -> None:
    """Register a custom approval callback `(command, reason) -> bool` (e.g. Web UI modal)."""
    global _approval_handler
    _approval_handler = handler


def run_bash(command: str, timeout: int = 120) -> str:
    is_safe, reason = check_command_safety(command)
    if not is_safe:
        if active_run.get() and active_run.get().settings.get("DESKTOP"):
            return f"[error] {reason}"
        if setting("INTERACTIVE_APPROVAL"):
            run = active_run.get()
            handler = run.approve_command if run else _approval_handler
            if handler is not None:
                approved = bool(handler(command, reason))
            else:
                ans = input(f"\n[SAFETY GATE] {reason}\nApprove execution? [y/N]: ").strip().lower()
                approved = ans in ("y", "yes")
            if not approved:
                return f"[error] {reason} (rejected by user)"
        else:
            return f"[error] {reason}"

    rc, output, killed = _run_command(command, timeout)
    if rc is None:
        partial = output
        if len(partial) > 2000:
            partial = partial[:2000] + "\n...(truncated)"
        return (
            f"[error] Command timed out after {timeout}s. "
            f"{'Process tree killed.' if killed else 'Process tree cleanup could not be verified.'}\n"
            f"Long-running processes (dev servers, watch modes) must NOT be run here — "
            f"use browser_test / quick_verify with start_command instead.\n"
            f"Partial output:\n{partial or '(no output)'}"
        )

    if len(output) > 30_000:
        total = len(output)
        output = (
            output[:15_000]
            + f"\n\n⚠️ OUTPUT TRUNCATED: showing 30000 of {total} chars (first 15k + last 15k).\n\n"
            + output[-15_000:]
        )
    exit_prefix = f"[exit_code={rc}]\n" if rc != 0 else ""
    return (exit_prefix + output) if output else f"(no output, exit_code={rc})"


def test_summary(output: str) -> tuple[int, int, int] | None:
    """Recognize runner summaries, never individual test names or arbitrary 'skipped' logs."""
    plain = re.sub(r"\x1b\[[0-9;]*[a-zA-Z]", "", output).replace("\r", "")
    counts = []
    for m in re.finditer(
        r"^(ℹ|#) tests (\d+)\n\1 suites \d+\n\1 pass (\d+)\n\1 fail (\d+)"
        r"(?:\n\1 cancelled (\d+))?(?:\n\1 skipped (\d+))?(?:\n\1 todo (\d+))?$", plain, re.M
    ):
        _, n, passed, failed, cancelled, skipped, todo = m.groups("0")
        bad = int(failed) + int(cancelled)
        counts.append((int(passed), bad, max(int(n)-int(passed)-bad, int(skipped)+int(todo), 0)))
    for m in re.finditer(
        r"^Ran (\d+) tests? in [0-9.]+s?\s*\n(?:OK(?: \(([^)\n]+)\))?|NO TESTS RAN|FAILED(?: \([^\n]+\))?)\s*$", plain, re.M
    ):
        skip = sum(int(n) for n in re.findall(r"(?:skipped|expected failures)=(\d+)", m[2] or ""))
        bad = int("FAILED" in m[0])
        counts.append((max(0, int(m[1])-skip-bad), bad, skip))
    for m in re.finditer(
        r"^[= ]*((?:\d+ (?:passed|failed|skipped|xfailed|xpassed|deselected|warnings?|errors?|rerun)(?:, )?)+|no tests ran)"
        r" in [0-9.]+s(?: \([0-9:]+\))?[= ]*$", plain, re.M | re.I
    ):
        totals = {k.lower():int(n) for n,k in re.findall(r"(\d+) (\w+)", m[1])}
        counts.append((totals.get("passed", 0), sum(totals.get(k, 0) for k in ("failed","error","errors")),
                       sum(totals.get(k, 0) for k in ("skipped","xfailed","xpassed","deselected"))))
    for m in re.finditer(r"^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;", plain, re.M):
        counts.append(tuple(map(int, m.groups())))
    for m in re.finditer(r"^Tests: +([^\n]+), \d+ total\s*$", plain, re.M):
        tally = {k:int(n) for n,k in re.findall(r"(\d+) (passed|skipped|failed|todo)", m[1])}
        counts.append((tally.get("passed",0), tally.get("failed",0), tally.get("skipped",0)+tally.get("todo",0)))
    if counts:
        return tuple(map(sum, zip(*counts)))
    if re.search(r"^(?:No tests found(?:, exiting with code \d+)?|No tests ran)\s*$", plain, re.M | re.I):
        return (0, 0, 0)
    return None


def _empty_node_passes(output: str, passed: int) -> int:
    """Node counts a file with no registered tests as one passing subtest.

    A file can also contain valid top-level assertions. Discount only reported
    JS entries that are demonstrably empty inside the current workspace.
    """
    plain = re.sub(r"\x1b\[[0-9;]*[a-zA-Z]", "", output).replace("\r", "")
    if not re.search(r"^(?:#|ℹ) tests \d+$", plain, re.M):
        return 0
    empty = 0
    trivia = re.compile(r"\A\#![^\n]*|//[^\n]*|/\*[\s\S]*?\*/|[\s;]+")
    matches = re.finditer(
        r"^(?:[✔✓] |ok \d+ - )(.{1,384}?\.[mc]?[jt]s)(?: \([\d.]+(?:ms|s)\))?$", plain, re.M | re.I
    )
    for i, match in enumerate(matches):
        if empty >= passed or i >= 256:
            break
        name = match[1].replace("\\", "/").removeprefix("./")
        if any(p in {"", ".", ".."} or ":" in p for p in name.split("/")):
            continue
        try:
            file = _resolve(name)
            if not file.is_file() or file.stat().st_size > 65536:
                continue
            with file.open("rb") as stream:
                raw = stream.read(65537)
            if len(raw) > 65536:
                continue
            body = raw.decode("utf-8-sig")
        except (OSError, RuntimeError, ValueError):
            continue
        pos = 0
        while item := trivia.match(body, pos):
            pos = item.end()
        if pos == len(body):
            empty += 1
    return empty


def quick_verify(
    commands: list[str] | None = None,
    url: str | None = None,
    dom_selector: str | None = None,
    min_elements: int = 1,
    start_command: str | None = None,
    port: int = 5173,
    timeout: int = 120,
    *, require_tests: bool = False,
) -> str:
    """
    Tight inner-loop deterministic verifier for the Builder:
      1. Runs build/typecheck/lint/unit-test commands and reports PASS/FAIL exit codes
      2. Optionally boots dev server + headless browser and asserts REAL DOM selector
         count >= min_elements (catches Vite SPA fallback HTTP 200 blank-page traps!)
    """
    report = ["=== QUICK VERIFY REPORT ==="]
    incomplete = not (commands or (url and dom_selector)) or bool(url) != bool(dom_selector)
    all_passed = True

    for cmd in (commands or []):
        if not isinstance(cmd, str) or not cmd.strip():
            incomplete = True
            report.append("[INCOMPLETE] 请填写验收命令。")
            continue
        is_safe, reason = check_command_safety(cmd)
        if not is_safe:
            report.append(f"[FAIL] {cmd} -> {reason}")
            all_passed = False
            continue
        rc, output, killed = _run_command(cmd, timeout)
        if rc is None:
            cleanup = "Process tree killed." if killed else "Process tree cleanup could not be verified."
            output = f"Timed out after {timeout}s. {cleanup}\n{output}"
        totals = test_summary(output) if rc == 0 or require_tests else None
        if totals and totals[0] and rc == 0:
            blank = _empty_node_passes(output, totals[0])
            if blank:
                totals = (totals[0]-blank, totals[1], totals[2]+blank)
                report.append(f"已排除 {blank} 个空白或只有注释的 Node 测试入口。")
        failed = rc != 0 or bool(totals and totals[1])
        empty = not failed and ((totals is not None and not totals[0]) or
                                (totals is None and require_tests))
        if failed:
            all_passed = False
        elif empty:
            incomplete = True
        status = "FAIL" if failed else "INCOMPLETE" if empty else "PASS"
        tail = output[-1000:]
        report.append(f"[{status}] (exit={rc if rc is not None else 'timeout'}) `$ {cmd}`")
        if totals is not None:
            report.append(f"通过 {totals[0]} · 失败 {totals[1]} · 跳过或待实现 {totals[2]}")
        if empty:
            report.append("未执行有效测试，请检查筛选条件和跳过项。" if totals is not None
                          else "没有可核对的测试统计，请查看命令输出。")
        if (failed or empty) and tail:
            report.append(f"  tail: {tail}")

    if url and dom_selector:
        if not HAS_PLAYWRIGHT:
            report.append("[INCOMPLETE] Playwright not installed; DOM assertion was not executed.")
            incomplete = True
        else:
            actions = [
                {"type": "evaluate", "value": f"document.querySelectorAll({json.dumps(dom_selector)}).length"},
            ]
            b_report = browser_test(
                url=url,
                actions=actions,
                screenshot=True,
                start_command=start_command,
                port=port,
            )
            stop_dev_server()
            m = re.search(r"JS eval result:\s*(\d+)", b_report)
            found = int(m.group(1)) if m else 0
            dom_ok = found >= min_elements and "Console errors" not in b_report
            if not dom_ok:
                all_passed = False
            report.append(
                f"[{'PASS' if dom_ok else 'FAIL'}] DOM `{dom_selector}` count={found} (expected >= {min_elements})"
            )
            if not dom_ok:
                report.append(b_report[:1500])

    verdict = ("GATES_FAILED" if not all_passed else
               "INCOMPLETE_VERIFICATION" if incomplete else "ALL_GATES_PASSED")
    report.append(f"=== VERDICT: {verdict} ===")
    return "\n".join(report)


# ---------------------------------------------------------------------------
# Structured Control-Plane Handoff & Memory Tools
# ---------------------------------------------------------------------------

def submit_contract(
    round_num: int,
    scope: str,
    deliverables: list[str],
    criteria: list[dict],
    out_of_scope: list[str] | None = None,
) -> str:
    """Publish a typed Sprint Contract to the structured MessageBus (and sync contract.md)."""
    parsed_criteria = [
        AcceptanceCriterion(
            id=str(c.get("id", f"AC-{i + 1}")),
            description=str(c.get("description", "")),
            tier=c.get("tier", "A"),
            verify_cmd=str(c.get("verify_cmd", "")),
        )
        for i, c in enumerate(criteria)
    ]
    proposal = ContractProposal(
        round_num=round_num,
        scope=scope,
        deliverables=deliverables,
        criteria=parsed_criteria,
        out_of_scope=out_of_scope or [],
    )
    bus = MessageBus(workspace_path())
    bus.save_contract(proposal)

    # Also write human-readable contract.md for auditability
    md_lines = [f"# Sprint Contract — Round {round_num}", "", "## Scope", scope, "", "## Acceptance Criteria"]
    for c in parsed_criteria:
        md_lines.append(f"- **[{c.tier}] {c.id}**: {c.description}" + (f" (`{c.verify_cmd}`)" if c.verify_cmd else ""))
    write_file(config.CONTRACT_FILE, "\n".join(md_lines) + "\n")
    bus.register_artifact(f"contract_r{round_num}", config.CONTRACT_FILE, f"Round {round_num} contract ({len(parsed_criteria)} ACs)")
    return f"Submitted structured contract for round {round_num} with {len(parsed_criteria)} criteria."


def review_contract(
    round_num: int,
    verdict: str,
    revision_notes: list[str] | None = None,
) -> str:
    """Submit a strict enum ContractVerdict ('APPROVED' or 'NEEDS_REVISION')."""
    v = ContractVerdict(
        round_num=round_num,
        verdict=verdict,  # validated strictly inside __post_init__
        revision_notes=revision_notes or [],
    )
    bus = MessageBus(workspace_path())
    bus.save_verdict(v)
    return f"Recorded contract verdict for round {round_num}: {v.verdict}"


def submit_evaluation(
    round_num: int,
    scores: dict[str, float],
    passed: bool,
    recommendation: str,
    ac_results: list[dict] | None = None,
    blocking_bugs: list[str] | None = None,
    improvements: list[str] | None = None,
) -> str:
    """Publish a typed EvalReport to the MessageBus (eliminates regex score scraping)."""
    parsed_ac = [
        ACResult(id=str(r.get("id", "")), passed=bool(r.get("passed", False)), evidence=str(r.get("evidence", "")))
        for r in (ac_results or [])
    ]
    avg = round(sum(float(v) for v in scores.values()) / len(scores), 2) if scores else 0.0
    sha = ""
    try:
        r = subprocess.run("git rev-parse --short HEAD", shell=True, cwd=workspace_path(), capture_output=True, text=True, timeout=5)
        sha = r.stdout.strip()
    except Exception:
        pass

    report = EvalReport(
        round_num=round_num,
        scores={k: float(v) for k, v in scores.items()},
        average_score=avg,
        passed=passed,
        ac_results=parsed_ac,
        blocking_bugs=blocking_bugs or [],
        improvements=improvements or [],
        git_commit_sha=sha,
        recommendation=recommendation,  # type: ignore[arg-type]
    )
    bus = MessageBus(workspace_path())
    bus.save_eval(report)

    md_lines = [
        f"# QA Evaluation — Round {round_num}",
        f"- **Average: {avg}/10** | Passed: `{passed}` | Recommendation: `{report.recommendation}` | Commit: `{sha}`",
        "",
        "## Scores",
    ]
    for k, v in report.scores.items():
        md_lines.append(f"- {k}: {v}/10")
    if report.blocking_bugs:
        md_lines += ["", "## Blocking Bugs"] + [f"- {b}" for b in report.blocking_bugs]
    if report.improvements:
        md_lines += ["", "## Required Improvements"] + [f"- {im}" for im in report.improvements]
    write_file(config.FEEDBACK_FILE, "\n".join(md_lines) + "\n")
    bus.register_artifact(f"feedback_r{round_num}", config.FEEDBACK_FILE, f"Round {round_num} eval avg={avg}/10 ({report.recommendation})")
    return f"Submitted structured evaluation for round {round_num}: avg={avg}/10, passed={passed}, rec={report.recommendation}"


def propose_memory_rule(
    key: str,
    value: str,
    scope: str = "episodic",
    path_globs: list[str] | None = None,
) -> str:
    """Stage a candidate user preference, repo convention, or pitfall lesson for human approval."""
    if scope not in ("user", "repo", "episodic"):
        return f"[error] Invalid scope '{scope}'. Use 'user', 'repo', or 'episodic'."
    sha = ""
    try:
        r = subprocess.run("git rev-parse --short HEAD", shell=True, cwd=workspace_path(), capture_output=True, text=True, timeout=5)
        sha = r.stdout.strip()
    except Exception:
        pass
    run = active_run.get()
    store = run.memory if run and run.memory else MemoryStore(workspace_path())
    entry = store.propose(key=key, value=value, scope=scope, path_globs=path_globs, commit_sha=sha, source="agent")  # type: ignore[arg-type]
    return (
        f"Proposed {entry.scope} memory '{entry.key}' (status=proposed, awaiting --approve-memory). "
        f"globs={entry.path_globs}"
    )


# ---------------------------------------------------------------------------
# Sub-agent delegation (context isolation + recursion guard)
# ---------------------------------------------------------------------------

def delegate_task(task: str, role: str = "assistant") -> str:
    from agents import Agent

    sub_tools = [s for s in TOOL_SCHEMAS if s["function"]["name"] != "delegate_task"]
    run = active_run.get()
    desktop = run and run.settings.get("DESKTOP")
    if desktop:
        if not task.strip() or len(task)>12000 or not role.strip() or len(role)>64:
            return "[error] Invalid delegation task or role"
        sub_tools = [s for s in sub_tools if s["function"]["name"] in READ_ONLY_TOOLS]
    sub = Agent(
        name=f"sub_{role}",
        system_prompt=(
            ("Read-only investigation. Never modify files or delegate. " if desktop else "") +
            f"You are a sub-agent with the role: {role}. "
            "Complete the assigned task concisely and return a structured summary:\n"
            "1. Findings / actions taken\n2. Exact file paths or symbols\n3. Issues encountered"
        ),
        use_tools=True,
        tool_schemas=sub_tools,
        run_context=active_run.get(),
    )
    before = run.telemetry.total_tokens if desktop and run.telemetry else 0
    if desktop:
        sub._emit("child.start", {"task":task, "role":role})
    result = None
    try:
        with span("subagent", role=sub.name):
            result = sub.run(task, safe_point=run.safe_point if run else None)
    finally:
        if desktop:
            sub._emit("child.end", {"status":"returned" if result else "incomplete",
                       "summary":(result or "")[:1000],
                       "tokens":run.telemetry.total_tokens-before if run.telemetry else None})
    if not result:
        return "[sub-agent returned no output]"
    return result[:8000] + ("\n...(truncated)" if len(result) > 8000 else "")


# ---------------------------------------------------------------------------
# Playwright browser testing (preserved + orphan-port & PIPE-deadlock safe)
# ---------------------------------------------------------------------------

@dataclass
class Preview:
    process: subprocess.Popen
    port: int
    command: str

    @property
    def url(self) -> str:
        return f"http://{ports.LOOPBACK_HOST}:{self.port}"


_previews: dict[Path, Preview] = {}
_preview_lock = RLock()


def get_preview_server_info(workspace: str | Path | None = None) -> dict:
    ws = Path(workspace or workspace_path()).resolve()
    with _preview_lock:
        preview = _previews.get(ws)
        if preview and preview.process.poll() is not None:
            stop_dev_server(ws)
            preview = None
        return {
            "running": preview is not None,
            "host": ports.LOOPBACK_HOST,
            "port": preview.port if preview else None,
            "url": preview.url if preview else None,
            "command": preview.command if preview else None,
            "pid": preview.process.pid if preview else None,
            "workspace": str(ws) if preview else None,
        }


def allocate_app_port(preferred_port: int | None = None) -> str:
    """
    Allocate a collision-free loopback TCP port on `127.0.0.1` for a generated
    interactive web page/app. Strictly avoids the fixed Harness UI port and any
    currently occupied port.
    """
    port = ports.port_registry.allocate_port(
        owner=f"agent:{workspace_path().name}",
        preferred=preferred_port,
    )
    return json.dumps({
        "host": ports.LOOPBACK_HOST,
        "port": port,
        "url": f"http://{ports.LOOPBACK_HOST}:{port}",
        "reserved_ui_port": config.HARNESS_UI_PORT,
    }, ensure_ascii=False)


def auto_detect_preview_command(workspace: str | Path, port: int) -> str | None:
    """Infer a loopback-bound (`127.0.0.1`) launch command for common web apps."""
    import sys

    ws = Path(workspace).resolve()
    pkg = ws / "package.json"
    if pkg.exists():
        try:
            data = json.loads(pkg.read_text(encoding="utf-8"))
            scripts = data.get("scripts") or {}
            deps = {**(data.get("dependencies") or {}), **(data.get("devDependencies") or {})}
            if "dev" in scripts:
                dev_script = str(scripts["dev"])
                if "vite" in dev_script or "vite" in deps:
                    return f"npm run dev -- --host {ports.LOOPBACK_HOST} --port {port} --strictPort"
                if "next" in dev_script or "next" in deps:
                    return f"npm run dev -- -H {ports.LOOPBACK_HOST} -p {port}"
                return f"npm run dev -- --host {ports.LOOPBACK_HOST} --port {port}"
            if "start" in scripts:
                return f"npm start"
        except Exception:
            pass

    for subdir in (ws / "dist", ws / "build", ws / "public", ws):
        if (subdir / "index.html").exists():
            if subdir == ws:
                return f'"{sys.executable}" -m http.server {port} --bind {ports.LOOPBACK_HOST}'
            rel = str(subdir.relative_to(ws)).replace("\\", "/")
            return f'"{sys.executable}" -m http.server {port} --bind {ports.LOOPBACK_HOST} --directory "{rel}"'

    return None


def _ensure_dev_server(
    start_command: str,
    port: int | None = None,
    startup_wait: int = 8,
    *,
    workspace: str | Path | None = None,
) -> tuple[str, int | None, str | None]:
    """
    Launch a workspace dev/preview server strictly on loopback `127.0.0.1` using
    a guaranteed-free port (never `config.HARNESS_UI_PORT` or any occupied port).
    Returns `(status_message, actual_port, loopback_url)`.
    """
    ws = Path(workspace or workspace_path()).resolve()
    with _preview_lock:
        info = get_preview_server_info(ws)
        if info["running"]:
            return f"Dev server already running (pid={info['pid']}, url={info['url']})", info["port"], info["url"]

        requested = int(port) if port is not None else None
        preferred = None if requested is None or ports.port_registry.is_reserved(requested) else requested
        actual = ports.port_registry.allocate_port(owner=str(ws), preferred=preferred)
        command = ports.rewrite_dev_command(start_command, requested, actual)
        log_path = ws / "_dev_server.log"
        try:
            with log_path.open("ab") as log_file:
                proc = WorkspaceProcess(command, shell=True, cwd=ws, env=ports.inject_loopback_env(actual, _command_env(command)),
                                        stdout=log_file, stderr=subprocess.STDOUT, **_popen_kwargs())
            preview = Preview(proc, actual, command)
            _previews[ws] = preview
            ready = False
            deadline = time.monotonic() + max(1.0, float(startup_wait))
            while time.monotonic() < deadline and proc.poll() is None:
                if ports.is_port_in_use(actual, ports.LOOPBACK_HOST):
                    ready = True
                    break
                time.sleep(0.25)
            if proc.poll() is not None:
                tail = log_path.read_text(errors="replace")[-2000:]
                stop_dev_server(ws)
                return f"[error] Dev server exited immediately: {tail}", None, None
            info = get_preview_server_info(ws)
            if not info["running"]:
                return "[error] Dev server exited during startup", None, None
            preview_file = ws / ".harness" / "preview.json"
            preview_file.parent.mkdir(parents=True, exist_ok=True)
            preview_file.write_text(json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")
            MessageBus(ws).publish("preview.started", "system", info)
        except BaseException:
            if ws in _previews:
                stop_dev_server(ws)
            else:
                ports.port_registry.release_port(actual)
            raise
        note = "" if ready else " (still warming up)"
        return f"Dev server started{note} (pid={proc.pid}, url={preview.url}). Log: _dev_server.log", actual, preview.url


def start_preview_server(
    start_command: str | None = None,
    preferred_port: int | None = None,
    startup_wait: int = 8,
    *, workspace: str | Path | None = None,
) -> str:
    """
    Launch the generated interactive web page on loopback `127.0.0.1` using a
    non-conflicting port (never `config.HARNESS_UI_PORT` or any occupied port).
    """
    ws = Path(workspace or workspace_path()).resolve()
    if not start_command:
        # Probe with a temporary allocation so auto-detected commands receive the exact port
        temp_port = ports.port_registry.allocate_port(
            owner=f"probe:{ws.name}",
            preferred=None if (preferred_port is None or ports.port_registry.is_reserved(preferred_port)) else preferred_port,
        )
        ports.port_registry.release_port(temp_port)
        start_command = auto_detect_preview_command(ws, temp_port)
        if not start_command:
            return "[error] Could not auto-detect how to start this workspace (no package.json or index.html). Provide start_command explicitly."
        preferred_port = temp_port

    msg, actual_port, url = _ensure_dev_server(start_command, preferred_port, startup_wait, workspace=ws)
    if msg.startswith("[error]"):
        return msg
    return json.dumps({
        "status": "running",
        "host": ports.LOOPBACK_HOST,
        "port": actual_port,
        "url": url,
        "message": msg,
    }, ensure_ascii=False)


def stop_dev_server(workspace: str | Path | None = None) -> str:
    ws = Path(workspace or workspace_path()).resolve()
    with _preview_lock:
        preview = _previews.pop(ws, None)
        if preview is None:
            return "No dev server running"
        killed = _kill_tree(preview.process)
        _wait_after_kill(preview.process)
        pid = preview.process.pid
        ports.port_registry.release_port(preview.port)
        MessageBus(ws).publish("preview.stopped", "system", {"pid": pid, "port": preview.port})
        if killed:
            return f"Dev server stopped (pid={pid}, released port={preview.port})"
        return f"[warning] Dev server process tree cleanup could not be verified (pid={pid})."


def browser_test(
    url: str,
    actions: list[dict] | None = None,
    screenshot: bool = True,
    start_command: str | None = None,
    port: int = 5173,
    startup_wait: int = 8,
) -> str:
    if not HAS_PLAYWRIGHT:
        return "[error] Playwright not installed. Run: pip install playwright && python -m playwright install chromium"

    report_lines = []
    target_url = ports.normalize_loopback_url(url)
    if start_command:
        server, actual_port, server_url = _ensure_dev_server(start_command, port, startup_wait)
        if server.startswith("[error]"):
            return server
        if actual_port is not None:
            target_url = ports.normalize_loopback_url(url, port=actual_port)
        report_lines.append(f"Server: {server}")

    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": 1280, "height": 720})
            console_errors: list[str] = []
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

            try:
                page.goto(target_url, timeout=15000)
                report_lines.append(f"Navigated to {target_url} — title: {page.title()}")
            except Exception as e:
                report_lines.append(f"[error] Navigation failed: {e}")
                browser.close()
                return "\n".join(report_lines)

            for action in (actions or []):
                action_type = action.get("type", "")
                selector = action.get("selector", "")
                value = action.get("value", "")
                delay = action.get("delay", 1000)
                try:
                    if action_type == "click":
                        page.click(selector, timeout=5000)
                        report_lines.append(f"Clicked: {selector}")
                    elif action_type == "fill":
                        page.fill(selector, value, timeout=5000)
                        report_lines.append(f"Filled '{selector}' with '{value[:50]}'")
                    elif action_type == "wait":
                        page.wait_for_timeout(delay)
                        report_lines.append(f"Waited {delay}ms")
                    elif action_type == "evaluate":
                        res = page.evaluate(value)
                        report_lines.append(f"JS eval result: {str(res)[:500]}")
                    elif action_type == "scroll":
                        page.evaluate(f"window.scrollBy(0, {value or 500})")
                        report_lines.append(f"Scrolled by {value or 500}px")
                except Exception as e:
                    report_lines.append(f"[error] Action {action_type}('{selector}'): {e}")
                page.wait_for_timeout(300)

            report_lines.append(f"Final URL: {page.url}")
            report_lines.append(f"Visible text (first 2000 chars): {page.inner_text('body')[:2000]}")
            if console_errors:
                report_lines.append(f"Console errors ({len(console_errors)}):")
                for err in console_errors[:10]:
                    report_lines.append(f"  - {err[:200]}")
            if screenshot:
                ss_path = workspace_path() / "_screenshot.png"
                page.screenshot(path=str(ss_path), full_page=False)
                report_lines.append("Screenshot saved to _screenshot.png")
            browser.close()
    except Exception as e:
        report_lines.append(f"[error] Browser test failed: {e}")

    return "\n".join(report_lines)


# ---------------------------------------------------------------------------
# OpenAI function-calling schemas
# ---------------------------------------------------------------------------

TOOL_SCHEMAS = [
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read a workspace file. Supports optional 1-indexed line offset & limit.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "offset": {"type": "integer"},
                    "limit": {"type": "integer"},
                },
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "edit_file",
            "description": (
                "Surgically replace exact old_string with new_string in an existing file. "
                "CRLF-safe and fails loudly if old_string is missing or non-unique. "
                "Prefer this over write_file when modifying existing files."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "old_string": {"type": "string"},
                    "new_string": {"type": "string"},
                    "replace_all": {"type": "boolean", "default": False},
                },
                "required": ["path", "old_string", "new_string"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "write_file",
            "description": "Create a new file or overwrite an entire file in the workspace.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "content": {"type": "string"},
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "grep_code",
            "description": "Search code in workspace using regex; skips .git/node_modules/dist.",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": {"type": "string"},
                    "directory": {"type": "string", "default": "."},
                    "file_glob": {"type": "string", "default": "*"},
                    "max_matches": {"type": "integer", "default": 50},
                    "ignore_case": {"type": "boolean", "default": False},
                },
                "required": ["pattern"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_files",
            "description": "List files in a directory recursively (skips node_modules/.git).",
            "parameters": {
                "type": "object",
                "properties": {"directory": {"type": "string", "default": "."}},
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_skill_file",
            "description": "Read a skill file from skills/ (e.g. 'skills/frontend-design/SKILL.md').",
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string"}},
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_observation",
            "description": "Reversibly read a previously masked tool observation by obs_id.",
            "parameters": {
                "type": "object",
                "properties": {"obs_id": {"type": "string"}},
                "required": ["obs_id"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_bash",
            "description": "Execute a shell command in workspace with process-tree timeout protection.",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {"type": "string"},
                    "timeout": {"type": "integer", "default": 120},
                },
                "required": ["command"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "delegate_task",
            "description": "Spawn a clean-context sub-agent for codebase exploration or long test runs.",
            "parameters": {
                "type": "object",
                "properties": {
                    "task": {"type": "string"},
                    "role": {"type": "string", "default": "assistant"},
                },
                "required": ["task"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "propose_memory_rule",
            "description": "Stage a reusable preference, repo convention, or pitfall lesson for approval.",
            "parameters": {
                "type": "object",
                "properties": {
                    "key": {"type": "string"},
                    "value": {"type": "string"},
                    "scope": {"type": "string", "enum": ["user", "repo", "episodic"], "default": "episodic"},
                    "path_globs": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["key", "value"],
            },
        },
    },
]

VERIFY_TOOL_SCHEMAS = [
    {
        "type": "function",
        "function": {
            "name": "quick_verify",
            "description": (
                "Run deterministic verification commands (typecheck/lint/tests) and optional "
                "real Playwright DOM selector count check inside the Builder's inner loop."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "commands": {"type": "array", "items": {"type": "string"}},
                    "url": {"type": "string"},
                    "dom_selector": {"type": "string"},
                    "min_elements": {"type": "integer", "default": 1},
                    "start_command": {"type": "string"},
                    "port": {"type": "integer", "default": 5173},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "allocate_app_port",
            "description": (
                "Allocate a guaranteed-free loopback TCP port on 127.0.0.1 for a generated "
                "interactive web page/app. Strictly skips the fixed Harness UI port and any "
                "already-occupied ports."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "preferred_port": {"type": "integer"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "start_preview_server",
            "description": (
                "Start the generated interactive web app strictly on loopback 127.0.0.1 using "
                "a non-conflicting free port (never the fixed Harness UI port or an occupied port) "
                "and publish its live preview URL to the Harness Workbench UI."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "start_command": {"type": "string"},
                    "preferred_port": {"type": "integer"},
                    "startup_wait": {"type": "integer", "default": 8},
                },
            },
        },
    },
]

BROWSER_TOOL_SCHEMAS = [
    {
        "type": "function",
        "function": {
            "name": "browser_test",
            "description": "Launch headless Chromium to interact with and verify a running web app.",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string"},
                    "actions": {"type": "array", "items": {"type": "object"}},
                    "screenshot": {"type": "boolean", "default": True},
                    "start_command": {"type": "string"},
                    "port": {"type": "integer", "default": 5173},
                    "startup_wait": {"type": "integer", "default": 8},
                },
                "required": ["url"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "stop_dev_server",
            "description": "Stop the background dev server started by browser_test.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
]

PROTOCOL_CONTRACT_SCHEMAS = [
    {
        "type": "function",
        "function": {
            "name": "submit_contract",
            "description": "Submit a structured Sprint Contract to the control-plane MessageBus.",
            "parameters": {
                "type": "object",
                "properties": {
                    "round_num": {"type": "integer"},
                    "scope": {"type": "string"},
                    "deliverables": {"type": "array", "items": {"type": "string"}},
                    "criteria": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": {"type": "string"},
                                "description": {"type": "string"},
                                "tier": {"type": "string", "enum": ["A", "B", "C"]},
                                "verify_cmd": {"type": "string"},
                            },
                            "required": ["id", "description"],
                        },
                    },
                    "out_of_scope": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["round_num", "scope", "deliverables", "criteria"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "review_contract",
            "description": "Record a strict enum ContractVerdict ('APPROVED' or 'NEEDS_REVISION').",
            "parameters": {
                "type": "object",
                "properties": {
                    "round_num": {"type": "integer"},
                    "verdict": {"type": "string", "enum": ["APPROVED", "NEEDS_REVISION"]},
                    "revision_notes": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["round_num", "verdict"],
            },
        },
    },
]

PROTOCOL_EVAL_SCHEMAS = [
    {
        "type": "function",
        "function": {
            "name": "submit_evaluation",
            "description": "Submit a structured QA EvalReport to the control-plane MessageBus.",
            "parameters": {
                "type": "object",
                "properties": {
                    "round_num": {"type": "integer"},
                    "scores": {"type": "object"},
                    "passed": {"type": "boolean"},
                    "recommendation": {"type": "string", "enum": ["PASS", "REFINE", "PIVOT"]},
                    "ac_results": {"type": "array", "items": {"type": "object"}},
                    "blocking_bugs": {"type": "array", "items": {"type": "string"}},
                    "improvements": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["round_num", "scores", "passed", "recommendation"],
            },
        },
    }
]

TOOL_DISPATCH = {
    "read_file": read_file,
    "edit_file": edit_file,
    "write_file": write_file,
    "grep_code": grep_code,
    "list_files": list_files,
    "read_skill_file": read_skill_file,
    "read_observation": read_observation,
    "run_bash": run_bash,
    "quick_verify": quick_verify,
    "allocate_app_port": allocate_app_port,
    "start_preview_server": start_preview_server,
    "delegate_task": delegate_task,
    "propose_memory_rule": propose_memory_rule,
    "browser_test": browser_test,
    "stop_dev_server": stop_dev_server,
    "submit_contract": submit_contract,
    "review_contract": review_contract,
    "submit_evaluation": submit_evaluation,
}


def execute_tool(name: str, arguments: dict) -> str:
    if name in {"request_user_input", "project_inventory"}:
        run = active_run.get()
        if not run or not run.settings.get("DESKTOP") or not run.ask_user:
            return "[error] Interactive desktop input is not available."
        try:
            if name == "project_inventory":
                from decisions import inventory
                return inventory(workspace_path())
            answer = run.ask_user(arguments.get("question"), arguments.get("options"))
            return json.dumps(answer, ensure_ascii=False)
        except (TypeError, ValueError) as exc:
            return f"[error] {exc}"
    fn = TOOL_DISPATCH.get(name)
    if fn is None:
        return f"[error] Unknown tool: {name}"
    try:
        run = active_run.get()
        if run and run.settings.get("DESKTOP"):
            if name not in READ_ONLY_TOOLS and name not in {
                "submit_contract", "review_contract", "submit_evaluation", "allocate_app_port", "stop_dev_server"
            }:
                if not run.approve_command or not run.approve_command(
                    json.dumps(arguments, ensure_ascii=False, indent=2), name
                ):
                    note = run.refusal() if run.refusal else ""
                    return "[error] Action declined in Harness Desktop." + (" User guidance (no permission): " + note if note else "")
        return fn(**arguments)
    except (RunPaused, BudgetExceededError):
        raise
    except Exception as e:
        return f"[error] {type(e).__name__}: {e}"
