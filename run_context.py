"""Run-scoped dependencies for tool dispatch, including parallel read workers."""
from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping

import config


@dataclass(frozen=True)
class RunContext:
    workspace: Path
    settings: Mapping[str, Any]
    telemetry: Any = None
    client: Any = None
    memory: Any = None
    on_event: Callable | None = None
    approve_command: Callable | None = None
    safe_point: Callable | None = None
    persist: Callable | None = None
    trace: Any = None
    gateway: Any = None
    ask_user: Callable | None = None
    refusal: Callable | None = None


active_run: ContextVar[RunContext | None] = ContextVar("harness_run", default=None)


@contextmanager
def bind_run(run: RunContext):
    token = active_run.set(run)
    try:
        yield
    finally:
        active_run.reset(token)


def workspace_path() -> Path:
    run = active_run.get()
    return run.workspace if run else Path(config.WORKSPACE).resolve()


def setting(name: str):
    run = active_run.get()
    return run.settings[name] if run and name in run.settings else getattr(config, name)
