"""A durable, single-worker priority queue with cooperative preemption."""
from __future__ import annotations

import json
import logging
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from uuid import uuid4

from checkpoint import RunCheckpoint, RunPaused, RunPreempted, process_lock, write_json

log = logging.getLogger("harness")
RUNNABLE = {"queued", "running", "preempted", "interrupted"}


@dataclass
class Job:
    id: str
    priority: int
    created_at_ns: int
    prompt: str
    plan: dict
    settings: dict


class TaskQueue:
    def __init__(self, directory: str | Path):
        self.directory = Path(directory).resolve()
        self.jobs = self.directory / "jobs"

    def submit(self, prompt: str, priority: int, plan: dict, settings: dict) -> Job:
        job = Job(uuid4().hex, priority, time.time_ns(), prompt, plan, settings)
        write_json(self.jobs / f"{job.id}.json", asdict(job))
        return job

    def workspace(self, job: Job) -> Path:
        return self.jobs / job.id

    def _entries(self) -> list[Job]:
        jobs = [
            Job(**json.loads(path.read_text(encoding="utf-8")))
            for path in self.jobs.glob("*.json")
        ]
        return sorted(jobs, key=lambda job: (-job.priority, job.created_at_ns, job.id))

    def state(self, job: Job) -> dict | None:
        return RunCheckpoint(self.workspace(job)).load()

    def entries(self):
        for job in self._entries():
            checkpoint = self.state(job)
            yield job, checkpoint["status"] if checkpoint else "queued"

    def has_higher_priority(self, current: Job) -> bool:
        for job in self._entries():
            if job.priority <= current.priority:
                break
            checkpoint = self.state(job)
            if not checkpoint or checkpoint["status"] in RUNNABLE:
                return True
        return False

    def drain(self, run_job) -> int:
        """Run available jobs. A later invocation can recover a stopped worker."""
        paused = False
        with process_lock(self.directory / "worker.lock"):
            while True:
                job = next((job for job, status in self.entries() if status in RUNNABLE), None)
                if job is None:
                    return 2 if paused else 0
                try:
                    run_job(job, lambda: self.has_higher_priority(job))
                except RunPreempted:
                    log.info("Yielded %s at priority %s.", job.id, job.priority)
                except RunPaused as exc:
                    paused = True
                    log.warning("Job %s paused: %s", job.id, exc)
