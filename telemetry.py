"""
Real-time telemetry, Prefix-Cache stability tracking, and mid-run budget circuit breaker.

Replaces post-hoc manual cost estimation with:
  - Per-agent & global prompt / completion / cached token accounting
  - Estimated USD cost calculation + hard mid-run circuit breaker (MAX_COST_USD / MAX_TOTAL_TOKENS)
  - Prefix-cache stability counter (detects how often compaction invalidates the prompt prefix)
  - Stage timing & JSON report persisted to `.harness/metrics.json`
"""
from __future__ import annotations

import json
import threading
import time
from dataclasses import asdict, dataclass
from math import floor
from pathlib import Path

import config
from run_context import setting


class BudgetExceededError(RuntimeError):
    """Raised when mid-run token or cost budget is exceeded so the agent can checkpoint cleanly."""


@dataclass(frozen=True, eq=False)
class BudgetLease:
    prompt_tokens: int
    output_tokens: int
    price: tuple[float, float, float]

    @property
    def cap(self) -> int:
        return self.prompt_tokens + self.output_tokens

    @property
    def upper_cost(self) -> float:
        return (self.prompt_tokens * self.price[0] + self.output_tokens * self.price[1]) / 1_000_000


@dataclass
class AgentMetrics:
    llm_calls: int = 0
    tool_calls: int = 0
    parallel_tool_batches: int = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    cached_tokens: int = 0
    observations_masked: int = 0
    compactions: int = 0
    resets: int = 0
    prefix_breaks: int = 0
    estimated_cost_usd: float = 0.0
    duration_sec: float = 0.0


class TelemetryTracker:
    def __init__(self, workspace: str | Path | None = None):
        self.workspace = Path(workspace or config.WORKSPACE).resolve()
        self.metrics_path = self.workspace / ".harness" / "metrics.json"
        self.started_at = time.time()
        self._lock = threading.RLock()
        self.agents: dict[str, AgentMetrics] = {}
        self.stage_durations: dict[str, float] = {}
        self.mode: str = "auto"
        self.outcome: str = "running"
        self._reserved: set[BudgetLease] = set()

    def _get(self, agent_name: str) -> AgentMetrics:
        if agent_name not in self.agents:
            self.agents[agent_name] = AgentMetrics()
        return self.agents[agent_name]

    def record_llm_usage(
        self,
        agent_name: str,
        prompt_tokens: int = 0,
        completion_tokens: int = 0,
        cached_tokens: int = 0,
        *,
        price: tuple[float, float, float] | None = None,
    ) -> None:
        with self._lock:
            m = self._get(agent_name)
            m.llm_calls += 1
            m.prompt_tokens += max(0, int(prompt_tokens))
            m.completion_tokens += max(0, int(completion_tokens))
            m.cached_tokens += max(0, int(cached_tokens))

            input_price, output_price, cached_ratio = price or (
                config.INPUT_PRICE_PER_M, config.OUTPUT_PRICE_PER_M, 0.25)
            cached_tokens = min(cached_tokens, prompt_tokens)
            uncached_prompt = prompt_tokens - cached_tokens
            # Cached tokens typically cost ~10-25% of normal input tokens
            call_cost = (
                (uncached_prompt * input_price)
                + (cached_tokens * input_price * cached_ratio)
                + (completion_tokens * output_price)
            ) / 1_000_000.0
            m.estimated_cost_usd += call_cost

    def reserve_call_budget(self, prompt_tokens: int, requested_max_tokens: int, *,
                            minimum: int = 512, reserve_tokens: int = 0,
                            price: tuple[float, float, float] | None = None) -> BudgetLease:
        price = price or (config.INPUT_PRICE_PER_M, config.OUTPUT_PRICE_PER_M, 0.25)
        if prompt_tokens < 0 or requested_max_tokens <= 0 or minimum <= 0 or min(price) < 0:
            raise ValueError("Invalid request budget inputs")
        max_tokens, max_cost = setting("MAX_TOTAL_TOKENS"), setting("MAX_COST_USD")
        with self._lock:
            allowed = requested_max_tokens
            if max_tokens > 0:
                remaining = max_tokens - self.total_tokens - sum(lease.cap for lease in self._reserved)
                allowed = min(allowed, remaining - prompt_tokens - reserve_tokens)
            if max_cost > 0:
                spent = sum(m.estimated_cost_usd for m in self.agents.values())
                reserved = sum(lease.upper_cost for lease in self._reserved)
                available = (max_cost - spent - reserved) * 1_000_000 - prompt_tokens * price[0]
                if available < 0:
                    allowed = 0
                elif price[1] > 0:
                    allowed = min(allowed, floor(available / price[1]))
            if allowed < min(minimum, requested_max_tokens):
                raise BudgetExceededError(f"Request needs {prompt_tokens} input tokens and at least "
                                          f"{min(minimum, requested_max_tokens)} output tokens within its budget")
            lease = BudgetLease(prompt_tokens, allowed, price)
            self._reserved.add(lease)
            return lease

    def settle(self, lease: BudgetLease, agent: str, usage: tuple[int, int, int] | None) -> None:
        """Zero usage cancels a pre-send lease. Unknown usage consumes its upper estimate."""
        with self._lock:
            self._reserved.remove(lease)
            if usage != (0, 0, 0):
                values = usage if usage is not None else (lease.prompt_tokens, lease.output_tokens, 0)
                self.record_llm_usage(agent, *values, price=lease.price)

    def record_tool_calls(self, agent_name: str, count: int, parallel: bool = False) -> None:
        with self._lock:
            m = self._get(agent_name)
            m.tool_calls += count
            if parallel and count > 1:
                m.parallel_tool_batches += 1

    def record_context_event(self, agent_name: str, event: str, count: int = 1) -> None:
        with self._lock:
            m = self._get(agent_name)
            if event == "mask":
                m.observations_masked += count
            elif event == "compact":
                m.compactions += count
            elif event == "reset":
                m.resets += count
            elif event == "prefix_break":
                m.prefix_breaks += count

    def record_stage(self, stage_name: str, duration_sec: float) -> None:
        with self._lock:
            self.stage_durations[stage_name] = round(
                self.stage_durations.get(stage_name, 0.0) + duration_sec, 2
            )

    @property
    def total_tokens(self) -> int:
        with self._lock:
            return sum(m.prompt_tokens + m.completion_tokens for m in self.agents.values())

    @property
    def total_cost_usd(self) -> float:
        with self._lock:
            return round(sum(m.estimated_cost_usd for m in self.agents.values()), 6)

    @property
    def cache_hit_ratio(self) -> float:
        with self._lock:
            prompt = sum(m.prompt_tokens for m in self.agents.values())
            cached = sum(m.cached_tokens for m in self.agents.values())
            return round(cached / prompt, 4) if prompt > 0 else 0.0

    def check_budget(self) -> None:
        max_tokens = setting("MAX_TOTAL_TOKENS")
        max_cost = setting("MAX_COST_USD")
        if max_tokens > 0 and self.total_tokens >= max_tokens:
            raise BudgetExceededError(
                f"Token budget exceeded: {self.total_tokens:,} >= {max_tokens:,}"
            )
        if max_cost > 0 and self.total_cost_usd >= max_cost:
            raise BudgetExceededError(
                f"Cost budget exceeded: ${self.total_cost_usd:.4f} >= ${max_cost:.4f}"
            )

    def snapshot(self) -> dict:
        with self._lock:
            total_prompt = sum(m.prompt_tokens for m in self.agents.values())
            total_completion = sum(m.completion_tokens for m in self.agents.values())
            total_cached = sum(m.cached_tokens for m in self.agents.values())
            hit_ratio = round(total_cached / total_prompt, 4) if total_prompt > 0 else 0.0
            return {
                "mode": self.mode,
                "outcome": self.outcome,
                "elapsed_sec": round(time.time() - self.started_at, 2),
                "total_tokens": total_prompt + total_completion,
                "total_prompt_tokens": total_prompt,
                "total_completion_tokens": total_completion,
                "total_cached_tokens": total_cached,
                "cache_hit_ratio": hit_ratio,
                "total_cost_usd": round(sum(m.estimated_cost_usd for m in self.agents.values()), 6),
                "stage_durations": dict(self.stage_durations),
                "agents": {k: asdict(v) for k, v in self.agents.items()},
            }

    def save(self) -> Path:
        self.metrics_path.parent.mkdir(parents=True, exist_ok=True)
        self.metrics_path.write_text(
            json.dumps(self.snapshot(), ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return self.metrics_path

    def restore(self, snapshot: dict) -> None:
        self.agents = {
            name: AgentMetrics(**metrics) for name, metrics in snapshot["agents"].items()
        }
        self.stage_durations = snapshot["stage_durations"].copy()
        self.started_at = time.time() - snapshot["elapsed_sec"]

    def format_summary(self) -> str:
        s = self.snapshot()
        return (
            f"mode={s['mode']} | elapsed={s['elapsed_sec']/60:.1f}m | "
            f"tokens={s['total_tokens']:,} (cached={s['total_cached_tokens']:,}, "
            f"hit={s['cache_hit_ratio']*100:.1f}%) | cost=${s['total_cost_usd']:.4f}"
        )
