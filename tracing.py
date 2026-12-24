"""Local JSONL spans with explicit causal parent links."""
from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
import json
from pathlib import Path
import threading
import time
from uuid import uuid4

from run_context import active_run


_parent: ContextVar[str | None] = ContextVar("harness_span", default=None)


class Trace:
    def __init__(self, workspace: Path, trace_id: str):
        self.trace_id = trace_id
        self.path = workspace / ".harness" / "traces" / f"{trace_id}.jsonl"
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()

    @contextmanager
    def span(self, name: str, **fields):
        current = uuid4().hex[:16]
        node = dict(trace_id=self.trace_id, span_id=current, parent_span_id=_parent.get(),
                    name=name, started_ns=time.time_ns(), attributes=fields)
        token = _parent.set(current)
        start = time.perf_counter_ns()
        try:
            yield fields
        except BaseException as exc:
            node["error_type"] = type(exc).__name__
            raise
        finally:
            _parent.reset(token)
            node["duration_ms"] = round((time.perf_counter_ns() - start) / 1e6, 3)
            with self._lock, self.path.open("a", encoding="utf-8") as file:
                file.write(json.dumps(node, ensure_ascii=False) + "\n")


@contextmanager
def span(name: str, **fields):
    run = active_run.get()
    if run is not None and run.trace is not None:
        with run.trace.span(name, **fields) as attributes:
            yield attributes
    else:
        yield fields


def inspect_trace(workspace: Path) -> dict:
    from checkpoint import RunCheckpoint

    state = RunCheckpoint(workspace).load()
    if state is None:
        raise ValueError("Workspace has no run checkpoint")
    path = workspace / ".harness" / "traces" / f"{state['run_id']}.jsonl"
    nodes = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            nodes.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    by_id = {node["span_id"]: node for node in nodes}
    for node in nodes:
        depth, parent = 0, by_id.get(node["parent_span_id"])
        while parent is not None:
            depth += 1
            parent = by_id.get(parent["parent_span_id"])
        node["depth"] = depth
    errors = sorted((n for n in nodes if n.get("error_type")),
                    key=lambda n: n["started_ns"] + n["duration_ms"] * 1e6)
    return {"trace_id": state["run_id"], "status": state["status"], "first_error": errors[0] if errors else None,
            "slowest": sorted(nodes, key=lambda n: -n["duration_ms"])[:3],
            "prefix_breaks": [n["span_id"] for n in nodes if n["attributes"].get("lcp_ratio", 1.0) < 1.0],
            "spans": sorted(nodes, key=lambda n: n["started_ns"])}
