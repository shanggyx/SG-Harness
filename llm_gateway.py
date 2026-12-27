"""OpenAI-compatible model gateway, with local admission and usage reconciliation."""
from __future__ import annotations

from collections import defaultdict, deque
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from functools import lru_cache
import hashlib
import json
import os
import random
import threading
import time
from types import SimpleNamespace
from api_protocol import endpoint_host, needs_responses, via_responses, ToolContinuations, google_field


import config
import attachments
import context
from rate_limiter import DualTokenBucket
from run_context import setting, active_run
from tracing import span


@dataclass(frozen=True)
class ModelTierConfig:
    model: str
    max_output_tokens: int
    reasoning_effort: str | None


@dataclass
class LLMResponse:
    text: str | None
    tool_calls: list
    finish_reason: str
    usage: tuple[int, int, int] | None
    reasoning_tokens: int = 0
    ttft_ms: float | None = None
    response_id: str = ""
    reports_cache: bool = False
    model: str = ''
    reported_model: bool = False


class ContextLengthError(RuntimeError):
    pass


class IncompleteStream(RuntimeError):
    pass


def _reports_cache(response):
    usage = getattr(response, "usage", None)
    return (getattr(usage, "prompt_cache_hit_tokens", None) is not None or
            getattr(getattr(usage, "prompt_tokens_details", None), "cached_tokens", None) is not None)


def _usage(response):
    usage = getattr(response, "usage", None)
    if usage is None:
        return None, 0
    cached = int(getattr(getattr(usage, "prompt_tokens_details", None), "cached_tokens", 0) or 0)
    cached = int(getattr(usage, "prompt_cache_hit_tokens", cached) or 0)
    reasoning = int(getattr(getattr(usage, "completion_tokens_details", None), "reasoning_tokens", 0) or 0)
    return (int(usage.prompt_tokens), int(usage.completion_tokens), cached), reasoning


@lru_cache(maxsize=64)
def _schema_tokens(serialized: str) -> int:
    return context.message_tokens({"content": serialized}) if serialized else 0


def _sdk_client(client):
    from openai import OpenAI
    return isinstance(client, OpenAI)


def output_parameter(client):
    # Explicit per-deployment override still has precedence. Do not infer a
    # compatible third-party endpoint's protocol from a user-defined model id.
    default = "max_completion_tokens" if endpoint_host(client) == "api.openai.com" else "max_tokens"
    field = os.getenv("HARNESS_CHAT_OUTPUT_FIELD") or default
    if field not in {"max_tokens", "max_completion_tokens"}:
        raise ValueError("HARNESS_CHAT_OUTPUT_FIELD must select a supported output field")
    return field


def finish_with_tools(reason, calls):
    # Some providers use STOP for a complete tool call. Its result still
    # needs a return trip to the model before the task can finish.
    return "tool_calls" if reason == "stop" and calls else reason


class OpenAIChatAdapter:
    def __init__(self, client):
        self.client = client
        self.continuations = ToolContinuations(client)

    def complete(self, tier, messages, schemas, cap, *, delta=None, safe_point=None):
        if needs_responses(self.client, tier.model, schemas, messages):
            return via_responses(self.client, tier, messages, schemas, cap, delta, safe_point, config.STREAM_LLM)
        request = dict(model=tier.model, messages=self.continuations.attach(tier.model, messages))
        request[output_parameter(self.client)] = cap
        ctx = active_run.get()
        if ctx and ctx.settings.get("COMPACT_DEEPSEEK") and tier.model.lower().startswith("deepseek-"):
            request["extra_body"]={"thinking":{"type":"disabled"}}
        if schemas:
            request.update(tools=schemas, tool_choice="auto")
        if tier.reasoning_effort:
            request["reasoning_effort"] = tier.reasoning_effort
        if not _sdk_client(self.client) or not config.STREAM_LLM:
            response = self.client.chat.completions.create(**request)
            choice = response.choices[0]
            for tc in choice.message.tool_calls or []:
                self.continuations.remember(tier.model, tc.id, tc.function.name, tc.function.arguments, google_field(tc))
            usage, reasoning = _usage(response)
            summary = getattr(choice.message,"reasoning_summary",None)
            if ctx and ctx.on_event and isinstance(summary,str) and summary:
                from activity import brief
                ctx.on_event("activity",dict(title="推理摘要",detail=brief(summary)))
            return LLMResponse(choice.message.content, choice.message.tool_calls or [], finish_with_tools(choice.finish_reason, choice.message.tool_calls),
                               usage, reasoning, response_id=getattr(response, "id", ""), reports_cache=_reports_cache(response),
                               model=getattr(response, 'model', '') or tier.model, reported_model=bool(getattr(response, 'model', '')))

        start = time.perf_counter()
        text, calls, signatures = [], {}, {}
        finish, first, usage, reasoning, response_id = None, None, None, 0, ""
        reports_cache = False
        actual_model = ''
        summary, analyzing = "", False
        stream = self.client.chat.completions.create(stream=True, stream_options={"include_usage": True}, **request)
        with stream:
            for frame in stream:
                if safe_point:
                    safe_point()
                actual_model = getattr(frame, 'model', '') or actual_model
                response_id = getattr(frame, "id", response_id)
                if frame.usage is not None:
                    usage, reasoning = _usage(frame)
                    reports_cache = _reports_cache(frame)
                if not frame.choices:
                    continue
                choice = frame.choices[0]
                finish = choice.finish_reason or finish
                if ctx and ctx.on_event:
                    # Forward only public summaries. Never record hidden reasoning deltas.
                    if not analyzing and getattr(choice.delta,"reasoning_content",None):
                        analyzing = True
                        ctx.on_event("activity",dict(title="模型分析中"))
                    part = getattr(choice.delta,"reasoning_summary",None)
                    if isinstance(part,str) and len(summary)<420:
                        summary += part[:420-len(summary)]
                content = choice.delta.content
                if content:
                    if first is None:
                        first = (time.perf_counter() - start) * 1000
                    text.append(content)
                    if delta:
                        delta(content)
                for item in choice.delta.tool_calls or []:
                    if first is None:
                        first = (time.perf_counter() - start) * 1000
                    field = google_field(item)
                    if field:
                        signatures[item.index] = field
                    call = calls.setdefault(item.index, ["", "", ""])
                    call[0] += item.id or ""
                    if item.function:
                        call[1] += item.function.name or ""
                        call[2] += item.function.arguments or ""
        if summary:
            from activity import brief
            ctx.on_event("activity",dict(title="推理摘要",detail=brief(summary)))
        if finish is None:
            raise IncompleteStream("Gateway stream ended before a terminal finish reason")
        for idx, signature in signatures.items():
            self.continuations.remember(tier.model, *calls[idx], signature)
        tool_calls = [SimpleNamespace(id=cid, function=SimpleNamespace(name=name, arguments=args))
                      for _, (cid, name, args) in sorted(calls.items())]
        return LLMResponse("".join(text) or None, tool_calls, finish_with_tools(finish, tool_calls), usage, reasoning, first, response_id, reports_cache, actual_model or tier.model, bool(actual_model))


_buckets = {}
_bucket_lock = threading.Lock()


def _limiter(model):
    key = (config.BASE_URL, model, config.LLM_RPM, config.LLM_TPM)
    with _bucket_lock:
        if key not in _buckets:
            _buckets[key] = DualTokenBucket(config.LLM_RPM, config.LLM_TPM)
        return _buckets[key]


def _retry_after(exc) -> float | None:
    raw = getattr(getattr(exc, "response", None), "headers", {}).get("Retry-After")
    if not raw:
        return None
    try:
        return max(0.0, float(raw))
    except ValueError:
        try:
            return max(0.0, parsedate_to_datetime(raw).timestamp() - time.time())
        except (TypeError, ValueError, OverflowError):
            return None


def _wait(delay, safe_point):
    deadline = time.monotonic() + delay
    while (left := deadline - time.monotonic()) > 0:
        if safe_point:
            safe_point()
        time.sleep(min(0.25, left))


class LLMGateway:
    def __init__(self, client, telemetry):
        self.adapter = OpenAIChatAdapter(client)
        self.telemetry = telemetry
        self._lengths = defaultdict(lambda: deque(maxlen=32))

    def complete(self, role, messages, schemas=None, *, safe_point=None, delta=None, lcp=1.0, round_num=1):
        role_key = role.upper()
        model = os.getenv(f"HARNESS_MODEL_{role_key}") or setting("MODEL")
        effort = os.getenv(f"HARNESS_EFFORT_{role_key}") or None
        if round_num > 1:
            model = os.getenv("HARNESS_MODEL_ESCALATION") or model
            effort = os.getenv("HARNESS_EFFORT_ESCALATION") or effort
        if active_run.get() and active_run.get().settings.get("DESKTOP"):
            model, effort = setting("MODEL"), None
        tier = ModelTierConfig(model, config.SUMMARIZER_OUTPUT if role == "summarizer" else config.LLM_MAX_OUTPUT, effort)
        serialized = json.dumps(schemas, ensure_ascii=False, sort_keys=True, separators=(",", ":")) if schemas else ""
        bundle = attachments.active.get() if role != "summarizer" else None
        if bundle:
            # Inject only into the outbound request, never into the checkpoint or chat journal.
            messages = bundle.api_messages(messages)
        input_tokens = context.count_tokens(messages) + _schema_tokens(serialized)
        if bundle:
            input_tokens += sum(int(sum(end - start for start, end in a["ranges"]) * 25) + 1 for _, a in bundle.audio)
            input_tokens += 1600 * len(bundle.images)  # planning reserve only, actual usage comes from provider
        history = self._lengths[role, tier.model]
        limiter = _limiter(tier.model)
        prompt_hash = hashlib.sha256(json.dumps(messages, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        for attempt in range(1, config.LLM_ATTEMPTS + 1):
            if safe_point:
                safe_point()
            budget = self.telemetry.reserve_call_budget(input_tokens, tier.max_output_tokens,
                minimum=config.MIN_COMPLETION_TOKENS,
                reserve_tokens=0 if role == "summarizer" else config.SUMMARY_RESERVE_TOKENS) if self.telemetry else None
            cap = budget.output_tokens if budget else tier.max_output_tokens
            estimate = min(cap, max(config.MIN_COMPLETION_TOKENS, sorted(history)[(len(history) * 9 - 1) // 10])) if history else cap
            lease = None
            response = None
            settled_usage = (0, 0, 0)
            started = False
            emitted = False

            def on_delta(text):
                nonlocal emitted
                emitted = True
                if delta:
                    delta(text)

            try:
                lease = limiter.acquire(input_tokens + estimate, timeout=config.LLM_TIMEOUT, safe_point=safe_point)
                with span("llm", role=role, model=tier.model, effort=tier.reasoning_effort, attempt=attempt,
                          prompt_hash=prompt_hash, lcp_ratio=lcp, output_cap=cap) as fields:
                    started = True
                    response = self.adapter.complete(tier, messages, schemas, cap, delta=on_delta, safe_point=safe_point)
                    settled_usage = response.usage
                    if response.usage:
                        history.append(response.usage[1])
                    fields.update(ttft_ms=response.ttft_ms, usage=response.usage, reasoning_tokens=response.reasoning_tokens,
                                  finish_reason=response.finish_reason, response_id=response.response_id)
                limiter.recover()
                return response
            except BaseException as exc:
                status = getattr(exc, "status_code", None)
                if started and status not in (400, 401, 403, 404, 422, 429) and _sdk_client(self.adapter.client):
                    settled_usage = None
                ctx = active_run.get()
                if started and ctx and ctx.settings.get("DESKTOP") and ctx.on_event:
                    # A failed HTTP attempt can consume a budget reservation even
                    # when the server never returns usage. Never add it to measured tokens.
                    ctx.on_event("model.unreported", dict(model=tier.model, attempt=attempt))
                if status == 400 and getattr(exc, "code", None) in {"context_length_exceeded", "context_window_exceeded"}:
                    raise ContextLengthError("Provider context window exceeded") from exc
                transient = status == 429 or (isinstance(status, int) and status >= 500) or type(exc).__name__ in {
                    "APITimeoutError", "APIConnectionError", "TimeoutError", "IncompleteStream"}
                if not started or not transient or emitted or attempt == config.LLM_ATTEMPTS:
                    raise
                hint = _retry_after(exc)
                delay = hint if hint is not None else random.uniform(0, min(12, 2 ** (attempt - 1)))
                if status == 429:
                    limiter.penalize(delay)
                if delay > config.LLM_TIMEOUT:
                    raise
            finally:
                if lease is not None:
                    spent = input_tokens + cap if settled_usage is None else sum(settled_usage[:2])
                    limiter.reconcile(lease, spent)
                if budget is not None:
                    self.telemetry.settle(budget, role, settled_usage)
            _wait(delay, safe_point)
        raise RuntimeError("No model request attempt was configured")
