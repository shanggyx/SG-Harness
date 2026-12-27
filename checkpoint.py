"""Durable execution state and process-scoped locks."""
from __future__ import annotations

import errno
import json
import os
import tempfile
import time
from contextlib import contextmanager
from copy import deepcopy
from pathlib import Path


TERMINAL_STATUSES = frozenset({
    "completed", "completed_passed", "completed_unverified",
    "completed_failed_acceptance", "completed_needs_human",
})

if os.name == "nt":
    import msvcrt
else:
    import fcntl


class RunPaused(RuntimeError):
    pass


class RunPreempted(RunPaused):
    pass


@contextmanager
def process_lock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as handle:
        handle.seek(0)
        try:
            if os.name == "nt":
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            raise RuntimeError(f"Already in use: {path.parent}") from exc
        # Closing the handle releases the lock, including on process death.
        yield


# A Windows reader can briefly lose access while another process replaces a file.
# Retry opening that snapshot only. Do not replay work or accept damaged JSON.
_SNAPSHOT_DELAYS = (0.005, 0.01, 0.02, 0.04, 0.08) if os.name == "nt" else ()


def read_json_snapshot(path: Path) -> dict:
    for delay in _SNAPSHOT_DELAYS:
        try:
            raw = path.read_text(encoding="utf-8")
        except PermissionError:
            time.sleep(delay)
        else:
            return json.loads(raw)
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, data: dict, *, sync: bool = True, indent: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.stem}-", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=indent)
            if sync:
                handle.flush()
                os.fsync(handle.fileno())
        for attempt in range(5):
            try:
                os.replace(tmp, path)
                break
            except PermissionError:
                if os.name != "nt" or attempt == 4:
                    raise
                time.sleep(0.02 * (attempt + 1))
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


class RunCheckpoint:
    def __init__(self, workspace: str | Path):
        self.path = Path(workspace) / ".harness" / "run.json"
        self.data: dict = {}

    def load(self) -> dict | None:
        try:
            saved = read_json_snapshot(self.path)
        except FileNotFoundError:
            return None
        if not isinstance(saved, dict) or saved.get("schema") != 1:
            raise ValueError(f"Unsupported checkpoint version: {self.path}")
        self.data = saved
        return self.data

    def save(self, **updates) -> None:
        # Publish state in memory only after its durable replacement succeeds.
        new_data = {**self.data, **deepcopy(updates)}
        write_json(self.path, new_data)
        self.data = new_data
