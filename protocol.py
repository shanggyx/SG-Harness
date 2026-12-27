"""
Structured inter-agent communication protocol (Control Plane + Data Plane).

Replaces fragile free-text Markdown parsing (e.g., substring `"APPROVED" in text`
which falsely matches `"NOT APPROVED"`, and regex score scraping) with:
  1. Typed control-plane schemas (ContractProposal, ContractVerdict, EvalReport)
  2. Data-plane artifact pointers (sha256 + byte_size + short summary)
  3. Thread-safe append-only JSONL Event Bus + optimistic-locked state board
"""
from __future__ import annotations

import hashlib
import json
import threading
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Literal

import config
from checkpoint import read_json_snapshot, write_json


VerdictType = Literal["APPROVED", "NEEDS_REVISION"]
RecommendationType = Literal["PASS", "REFINE", "PIVOT"]
TierType = Literal["A", "B", "C"]


@dataclass
class AcceptanceCriterion:
    id: str
    description: str
    tier: TierType = "A"
    verify_cmd: str = ""


@dataclass
class ContractProposal:
    round_num: int
    scope: str
    deliverables: list[str]
    criteria: list[AcceptanceCriterion]
    out_of_scope: list[str] = field(default_factory=list)
    proposed_by: str = "contract_proposer"
    created_at: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "ContractProposal":
        criteria = [
            AcceptanceCriterion(**c) if isinstance(c, dict) else c
            for c in data.get("criteria", [])
        ]
        return cls(
            round_num=int(data.get("round_num", 1)),
            scope=str(data.get("scope", "")),
            deliverables=list(data.get("deliverables", [])),
            criteria=criteria,
            out_of_scope=list(data.get("out_of_scope", [])),
            proposed_by=str(data.get("proposed_by", "contract_proposer")),
            created_at=float(data.get("created_at", time.time())),
        )


@dataclass
class ContractVerdict:
    round_num: int
    verdict: VerdictType
    revision_notes: list[str] = field(default_factory=list)
    reviewed_by: str = "contract_reviewer"
    created_at: float = field(default_factory=time.time)

    def __post_init__(self) -> None:
        normalized = str(self.verdict).strip().upper()
        if normalized not in ("APPROVED", "NEEDS_REVISION"):
            raise ValueError(
                f"Invalid contract verdict '{self.verdict}'. "
                "Must be strictly 'APPROVED' or 'NEEDS_REVISION'."
            )
        self.verdict = normalized  # type: ignore[assignment]

    @property
    def is_approved(self) -> bool:
        return self.verdict == "APPROVED"

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "ContractVerdict":
        return cls(
            round_num=int(data.get("round_num", 1)),
            verdict=data["verdict"],
            revision_notes=list(data.get("revision_notes", [])),
            reviewed_by=str(data.get("reviewed_by", "contract_reviewer")),
            created_at=float(data.get("created_at", time.time())),
        )


@dataclass
class ACResult:
    id: str
    passed: bool
    evidence: str = ""


@dataclass
class EvalReport:
    round_num: int
    scores: dict[str, float]
    average_score: float
    passed: bool
    ac_results: list[ACResult] = field(default_factory=list)
    blocking_bugs: list[str] = field(default_factory=list)
    improvements: list[str] = field(default_factory=list)
    git_commit_sha: str = ""
    recommendation: RecommendationType = "REFINE"
    created_at: float = field(default_factory=time.time)

    def __post_init__(self) -> None:
        rec = str(self.recommendation).strip().upper()
        if rec not in ("PASS", "REFINE", "PIVOT"):
            raise ValueError(f"Invalid recommendation: {self.recommendation}")
        self.recommendation = rec  # type: ignore[assignment]
        if self.scores and self.average_score <= 0:
            self.average_score = round(sum(self.scores.values()) / len(self.scores), 2)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "EvalReport":
        ac_results = [
            ACResult(**r) if isinstance(r, dict) else r
            for r in data.get("ac_results", [])
        ]
        return cls(
            round_num=int(data.get("round_num", 1)),
            scores={str(k): float(v) for k, v in data.get("scores", {}).items()},
            average_score=float(data.get("average_score", 0.0)),
            passed=bool(data.get("passed", False)),
            ac_results=ac_results,
            blocking_bugs=list(data.get("blocking_bugs", [])),
            improvements=list(data.get("improvements", [])),
            git_commit_sha=str(data.get("git_commit_sha", "")),
            recommendation=data.get("recommendation", "REFINE"),
            created_at=float(data.get("created_at", time.time())),
        )


@dataclass
class ArtifactPointer:
    """Data-plane pointer: agents exchange lightweight references instead of full dumps."""
    artifact_id: str
    path: str
    sha256: str
    byte_size: int
    summary: str
    created_at: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class MessageBus:
    """
    Thread-safe structured event bus + optimistic-locked state board stored under
    `<workspace>/.harness/`.
    """

    def __init__(self, workspace: str | Path | None = None):
        self.workspace = Path(workspace or config.WORKSPACE).resolve()
        self.meta_dir = self.workspace / ".harness"
        self.events_path = self.meta_dir / "events.jsonl"
        self.state_path = self.meta_dir / "state.json"
        self._lock = threading.Lock()
        self.meta_dir.mkdir(parents=True, exist_ok=True)
        try:
            self.state_path.stat()
        except FileNotFoundError:
            self._write_state({"version": 0, "artifacts": {}, "contracts": {}, "verdicts": {}, "evals": {}})

    def _read_state(self) -> dict[str, Any]:
        try:
            return read_json_snapshot(self.state_path)
        except FileNotFoundError:
            return {"version": 0, "artifacts": {}, "contracts": {}, "verdicts": {}, "evals": {}}

    def _write_state(self, state: dict[str, Any]) -> None:
        # Unique temporary files and the same Windows replacement handling as
        # checkpoints. The live board still flushes on close, without an fsync.
        write_json(self.state_path, state, sync=False, indent=2)

    def publish(self, event_type: str, sender: str, payload: dict[str, Any]) -> dict[str, Any]:
        event = {
            "ts": time.time(),
            "event_type": event_type,
            "sender": sender,
            "payload": payload,
        }
        with self._lock:
            with open(self.events_path, "a", encoding="utf-8") as f:
                f.write(json.dumps(event, ensure_ascii=False) + "\n")
        return event

    def reset_round_state(self) -> None:
        """Start a new task without reusing a previous task's round decisions."""
        with self._lock:
            version = self._read_state().get("version", 0) + 1
            self._write_state({
                "version": version, "artifacts": {}, "contracts": {}, "verdicts": {}, "evals": {},
            })

    def read_events(self, event_type: str | None = None) -> list[dict[str, Any]]:
        if not self.events_path.exists():
            return []
        out = []
        for line in self.events_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            ev = json.loads(line)
            if event_type is None or ev.get("event_type") == event_type:
                out.append(ev)
        return out

    def update_state_cas(self, expected_version: int, mutator) -> dict[str, Any]:
        """Optimistic concurrency update: rejects stale writes from parallel sub-agents."""
        with self._lock:
            state = self._read_state()
            if state.get("version", 0) != expected_version:
                raise RuntimeError(
                    f"Optimistic lock conflict: expected version {expected_version}, "
                    f"actual {state.get('version', 0)}"
                )
            mutator(state)
            state["version"] = expected_version + 1
            self._write_state(state)
            return state

    def register_artifact(self, artifact_id: str, rel_path: str, summary: str) -> ArtifactPointer:
        full = (self.workspace / rel_path).resolve()
        data = full.read_bytes() if full.exists() else b""
        ptr = ArtifactPointer(
            artifact_id=artifact_id,
            path=rel_path,
            sha256=hashlib.sha256(data).hexdigest()[:16],
            byte_size=len(data),
            summary=summary,
        )
        with self._lock:
            state = self._read_state()
            state.setdefault("artifacts", {})[artifact_id] = ptr.to_dict()
            state["version"] = state.get("version", 0) + 1
            self._write_state(state)
        self.publish("artifact.registered", "system", ptr.to_dict())
        return ptr

    def save_contract(self, proposal: ContractProposal) -> None:
        key = str(proposal.round_num)
        with self._lock:
            state = self._read_state()
            state.setdefault("contracts", {})[key] = proposal.to_dict()
            state["version"] = state.get("version", 0) + 1
            self._write_state(state)
        self.publish("contract.proposed", proposal.proposed_by, proposal.to_dict())

    def load_contract(self, round_num: int) -> ContractProposal | None:
        state = self._read_state()
        raw = state.get("contracts", {}).get(str(round_num))
        return ContractProposal.from_dict(raw) if raw else None

    def save_verdict(self, verdict: ContractVerdict) -> None:
        key = str(verdict.round_num)
        with self._lock:
            state = self._read_state()
            state.setdefault("verdicts", {})[key] = verdict.to_dict()
            state["version"] = state.get("version", 0) + 1
            self._write_state(state)
        self.publish("contract.reviewed", verdict.reviewed_by, verdict.to_dict())

    def load_verdict(self, round_num: int) -> ContractVerdict | None:
        state = self._read_state()
        raw = state.get("verdicts", {}).get(str(round_num))
        return ContractVerdict.from_dict(raw) if raw else None

    def save_eval(self, report: EvalReport) -> None:
        key = str(report.round_num)
        with self._lock:
            state = self._read_state()
            state.setdefault("evals", {})[key] = report.to_dict()
            state["version"] = state.get("version", 0) + 1
            self._write_state(state)
        self.publish("eval.submitted", "evaluator", report.to_dict())

    def load_eval(self, round_num: int) -> EvalReport | None:
        state = self._read_state()
        raw = state.get("evals", {}).get(str(round_num))
        return EvalReport.from_dict(raw) if raw else None

    def render_handoff_brief(self, round_num: int) -> str:
        """Compact, structured handoff summary instead of forcing agents to re-read huge Markdown."""
        state = self._read_state()
        lines = [f"## Structured State Brief (state_version={state.get('version', 0)})"]
        artifacts = state.get("artifacts", {})
        if artifacts:
            lines.append("### Registered Artifacts (read only what you need)")
            for aid, ptr in artifacts.items():
                lines.append(
                    f"- `{aid}` -> `{ptr['path']}` ({ptr['byte_size']}B, sha={ptr['sha256']}): {ptr['summary']}"
                )
        contract = self.load_contract(round_num)
        if contract:
            lines.append(f"### Round {round_num} Contract ({len(contract.criteria)} criteria)")
            for c in contract.criteria:
                cmd = f" | verify: `{c.verify_cmd}`" if c.verify_cmd else ""
                lines.append(f"- [{c.tier}] {c.id}: {c.description}{cmd}")
        prev_eval = self.load_eval(round_num - 1) if round_num > 1 else None
        if prev_eval:
            failed_acs = [r for r in prev_eval.ac_results if not r.passed]
            lines.append(
                f"### Previous Eval (Round {prev_eval.round_num}): avg={prev_eval.average_score}/10, "
                f"rec={prev_eval.recommendation}, failed_acs={len(failed_acs)}"
            )
            for bug in prev_eval.blocking_bugs[:5]:
                lines.append(f"- [BLOCKING] {bug}")
        return "\n".join(lines)
