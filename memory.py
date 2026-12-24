"""
Three-layer persistent preference & episodic memory manager.

Solves stateless single-shot runs so iterative follow-up updates remember:
  1. User Preferences (global across projects): tech stack, code style, UI taste
  2. Repo Conventions (project-scoped): build/test commands, CLAUDE.md / AGENTS.md
  3. Episodic Lessons (pitfalls learned): bound to path_globs + last_verified_commit

Anti-rot guardrails:
  - Implicit lessons enter as `proposed` candidates and require approval before promotion
  - Prefix rendering stays deterministic & sorted to protect Prompt Prefix Caching
  - Path-glob rules are injected only when relevant files are touched
  - Stale/conflicting memories decay in confidence instead of silently poisoning runs
"""
from __future__ import annotations

import fnmatch
import json
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Literal

import config


ScopeType = Literal["user", "repo", "episodic"]
StatusType = Literal["active", "proposed", "stale"]


@dataclass
class MemoryEntry:
    key: str
    value: str
    scope: ScopeType
    status: StatusType = "active"
    confidence: float = 1.0
    path_globs: list[str] = field(default_factory=list)
    last_verified_commit: str = ""
    hit_count: int = 0
    updated_at: float = field(default_factory=time.time)
    source: str = "manual"

    def matches_paths(self, paths: list[str]) -> bool:
        if not self.path_globs:
            return True
        for p in paths:
            norm = p.replace("\\", "/")
            for pat in self.path_globs:
                if fnmatch.fnmatch(norm, pat) or fnmatch.fnmatch(Path(norm).name, pat):
                    return True
        return False

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict) -> "MemoryEntry":
        return cls(**data)


class MemoryStore:
    """Manages global user preferences + workspace repo & episodic memories."""

    def __init__(
        self,
        workspace: str | Path | None = None,
        user_store_path: str | Path | None = None,
    ):
        self.workspace = Path(workspace or config.WORKSPACE).resolve()
        self.repo_dir = self.workspace / ".harness"
        self.repo_dir.mkdir(parents=True, exist_ok=True)
        self.repo_file = self.repo_dir / "repo_memory.json"
        self.episodic_file = self.repo_dir / "episodic_memory.json"

        default_user = Path(config.USER_MEMORY_PATH).expanduser().resolve()
        self.user_file = Path(user_store_path).resolve() if user_store_path else default_user
        self.user_file.parent.mkdir(parents=True, exist_ok=True)

    def _path_for_scope(self, scope: ScopeType) -> Path:
        if scope == "user":
            return self.user_file
        if scope == "repo":
            return self.repo_file
        return self.episodic_file

    def _load(self, scope: ScopeType) -> dict[str, MemoryEntry]:
        path = self._path_for_scope(scope)
        if not path.exists():
            return {}
        raw = json.loads(path.read_text(encoding="utf-8"))
        return {k: MemoryEntry.from_dict(v) for k, v in raw.items()}

    def _save(self, scope: ScopeType, entries: dict[str, MemoryEntry]) -> None:
        path = self._path_for_scope(scope)
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = {k: entries[k].to_dict() for k in sorted(entries.keys())}
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(path)

    # ------------------------------------------------------------------
    # CRUD & Promotion workflow
    # ------------------------------------------------------------------

    def set_entry(
        self,
        key: str,
        value: str,
        scope: ScopeType = "user",
        status: StatusType = "active",
        path_globs: list[str] | None = None,
        commit_sha: str = "",
        source: str = "manual",
        confidence: float = 1.0,
    ) -> MemoryEntry:
        entries = self._load(scope)
        entry = MemoryEntry(
            key=key.strip(),
            value=value.strip(),
            scope=scope,
            status=status,
            confidence=confidence,
            path_globs=path_globs or [],
            last_verified_commit=commit_sha,
            source=source,
        )
        entries[entry.key] = entry
        self._save(scope, entries)
        return entry

    def propose(
        self,
        key: str,
        value: str,
        scope: ScopeType = "episodic",
        path_globs: list[str] | None = None,
        commit_sha: str = "",
        source: str = "agent",
    ) -> MemoryEntry:
        """Stage an implicit preference/lesson without polluting active prompts yet."""
        return self.set_entry(
            key=key,
            value=value,
            scope=scope,
            status="proposed",
            path_globs=path_globs,
            commit_sha=commit_sha,
            source=source,
            confidence=0.6,
        )

    def approve(self, key: str, scope: ScopeType | None = None) -> bool:
        scopes: tuple[ScopeType, ...] = (scope,) if scope else ("episodic", "repo", "user")
        for sc in scopes:
            entries = self._load(sc)
            if key in entries:
                entries[key].status = "active"
                entries[key].confidence = max(entries[key].confidence, 0.9)
                entries[key].updated_at = time.time()
                self._save(sc, entries)
                return True
        return False

    def approve_all_proposed(self) -> int:
        count = 0
        for sc in ("user", "repo", "episodic"):
            entries = self._load(sc)  # type: ignore[arg-type]
            changed = False
            for entry in entries.values():
                if entry.status == "proposed":
                    entry.status = "active"
                    entry.confidence = max(entry.confidence, 0.9)
                    entry.updated_at = time.time()
                    changed = True
                    count += 1
            if changed:
                self._save(sc, entries)  # type: ignore[arg-type]
        return count

    def record_conflict(self, key: str, scope: ScopeType = "episodic", penalty: float = 0.4) -> None:
        entries = self._load(scope)
        if key not in entries:
            return
        entries[key].confidence = max(0.0, round(entries[key].confidence - penalty, 2))
        if entries[key].confidence < 0.4:
            entries[key].status = "stale"
        entries[key].updated_at = time.time()
        self._save(scope, entries)

    def decay_stale_memories(self, current_commit: str, min_confidence: float = 0.4) -> int:
        """Mark episodic memories tied to old commits with low confidence as stale."""
        entries = self._load("episodic")
        decayed = 0
        for entry in entries.values():
            if entry.status != "active":
                continue
            if current_commit and entry.last_verified_commit and entry.last_verified_commit != current_commit:
                entry.confidence = max(0.0, round(entry.confidence - 0.15, 2))
                if entry.confidence < min_confidence:
                    entry.status = "stale"
                    decayed += 1
        self._save("episodic", entries)
        return decayed

    def list_all(self, include_proposed: bool = True) -> dict[str, list[MemoryEntry]]:
        result: dict[str, list[MemoryEntry]] = {}
        for sc in ("user", "repo", "episodic"):
            entries = list(self._load(sc).values())  # type: ignore[arg-type]
            if not include_proposed:
                entries = [e for e in entries if e.status == "active"]
            result[sc] = sorted(entries, key=lambda e: e.key)
        return result

    # ------------------------------------------------------------------
    # Prompt rendering (cache-stable prefix + glob-scoped suffix)
    # ------------------------------------------------------------------

    def _read_repo_instruction_files(self) -> str:
        """Auto-load CLAUDE.md / AGENTS.md if present in workspace root."""
        blocks = []
        for fname in ("CLAUDE.md", "AGENTS.md"):
            p = self.workspace / fname
            if p.exists():
                text = p.read_text(encoding="utf-8", errors="replace").strip()[:4000]
                if text:
                    blocks.append(f"### Loaded from `{fname}`\n{text}")
        return "\n\n".join(blocks)

    def render_prefix_prompt(self) -> str:
        """
        Render deterministic, sorted global/repo preferences for the static system
        prompt prefix (no timestamps -> preserves Prompt Prefix Caching).
        """
        sections = []

        user_active = [
            e for e in self._load("user").values()
            if e.status == "active" and not e.path_globs and e.confidence >= 0.4
        ]
        if user_active:
            lines = ["### User Preferences (Global)"]
            for e in sorted(user_active, key=lambda x: x.key):
                lines.append(f"- **{e.key}**: {e.value}")
            sections.append("\n".join(lines))

        repo_active = [
            e for e in self._load("repo").values()
            if e.status == "active" and not e.path_globs and e.confidence >= 0.4
        ]
        if repo_active:
            lines = ["### Repository Conventions"]
            for e in sorted(repo_active, key=lambda x: x.key):
                lines.append(f"- **{e.key}**: {e.value}")
            sections.append("\n".join(lines))

        epi_global = [
            e for e in self._load("episodic").values()
            if e.status == "active" and not e.path_globs and e.confidence >= 0.5
        ]
        if epi_global:
            lines = ["### Verified Project Pitfalls & Lessons"]
            for e in sorted(epi_global, key=lambda x: x.key):
                lines.append(f"- **{e.key}**: {e.value}")
            sections.append("\n".join(lines))

        repo_docs = self._read_repo_instruction_files()
        if repo_docs:
            sections.append(repo_docs)

        if not sections:
            return ""
        return "\n\n## Persistent Preferences & Conventions\n" + "\n\n".join(sections) + "\n"

    def render_scoped_rules(self, active_paths: list[str]) -> str:
        """Return only path-glob-scoped rules matching the files currently being touched."""
        if not active_paths:
            return ""
        matched: list[MemoryEntry] = []
        for sc in ("user", "repo", "episodic"):
            for e in self._load(sc).values():  # type: ignore[arg-type]
                if e.status == "active" and e.path_globs and e.confidence >= 0.4:
                    if e.matches_paths(active_paths):
                        matched.append(e)
        if not matched:
            return ""
        lines = ["[Scoped Rules triggered for active files]"]
        for e in sorted(matched, key=lambda x: (x.scope, x.key)):
            lines.append(f"- ({e.scope}) **{e.key}** [{', '.join(e.path_globs)}]: {e.value}")
        return "\n".join(lines)
