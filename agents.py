"""
Agent implementation (Harness v2):
  - Stage 1 zero-LLM Observation Masking before expensive LLM compaction
  - Prefix-Cache stability tracking
  - Parallel execution of read-only tool batches via ThreadPoolExecutor
  - Scoped preference/pitfall rule injection when matching file paths are touched
  - Real-time Telemetry + mid-run BudgetExceededError graceful checkpointing
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from copy import deepcopy
from dataclasses import replace
import json
import logging
import time

import config
import context
import tools
from checkpoint import RunCheckpoint, RunPaused
from llm_gateway import ContextLengthError, LLMGateway
from memory import MemoryStore
from run_context import RunContext, active_run, bind_run, setting, workspace_path
from telemetry import TelemetryTracker
from tracing import span

log = logging.getLogger("harness")

_client: OpenAI | None = None


def get_client() -> OpenAI:
    global _client
    if _client is None:
        from openai import OpenAI
        _client = OpenAI(
            api_key=config.API_KEY,
            base_url=config.BASE_URL,
            timeout=config.LLM_TIMEOUT,
            max_retries=0,
        )
    return _client


def llm_call_simple(messages: list[dict], client=None, on_usage=None) -> str:
    c = client or get_client()
    resp = c.chat.completions.create(
        model=config.MODEL,
        messages=messages,
        max_tokens=10000,
    )
    if on_usage:
        on_usage(*_extract_usage(resp))
    return resp.choices[0].message.content or ""


def _extract_usage(response) -> tuple[int, int, int]:
    """Extract (prompt_tokens, completion_tokens, cached_tokens) safely across providers."""
    usage = getattr(response, "usage", None)
    if not usage:
        return 0, 0, 0
    prompt = int(getattr(usage, "prompt_tokens", 0) or 0)
    completion = int(getattr(usage, "completion_tokens", 0) or 0)
    cached = 0
    details = getattr(usage, "prompt_tokens_details", None)
    if details is not None:
        cached = int(getattr(details, "cached_tokens", 0) or 0)
    return prompt, completion, cached


class Agent:
    def __init__(
        self,
        name: str,
        system_prompt: str,
        use_tools: bool = True,
        extra_tool_schemas: list[dict] | None = None,
        tool_schemas: list[dict] | None = None,
        telemetry: TelemetryTracker | None = None,
        memory_store: MemoryStore | None = None,
        client=None,
        on_event=None,
        poll_steer=None,
        run_context: RunContext | None = None,
    ):
        self.name = name
        self.system_prompt = system_prompt
        self.use_tools = use_tools
        self.extra_tool_schemas = extra_tool_schemas or []
        self.tool_schemas = tool_schemas
        self.run_context = run_context
        self.telemetry = telemetry or (run_context.telemetry if run_context else None)
        self.memory_store = memory_store or (run_context.memory if run_context else None)
        self._injected_client = client or (run_context.client if run_context else None)
        self.on_event = on_event or (run_context.on_event if run_context else None)
        self.poll_steer = poll_steer

    def _emit(self, event_type: str, payload: dict) -> None:
        if self.on_event is not None:
            try:
                self.on_event(event_type, {"agent": self.name, **payload})
            except Exception:
                pass

    def _dispatch(self, name: str, arguments: dict) -> str:
        with span("tool", role=self.name, tool=name) as fields:
            result = tools.execute_tool(name, arguments)
            run = active_run.get()
            if (run and run.settings.get("CHECK_SOURCE") and name in {"write_file","edit_file"}
                    and not str(result).startswith("[error]")):
                from validation import check_source
                diagnostic = check_source(tools._resolve(arguments["path"]), run.settings.get("SQL_SCHEMA",""))
                if diagnostic:
                    result = diagnostic + "\n" + result
            fields["failed"] = str(result).startswith(("[error]", "[exit_code="))
            return result

    def _execute_tool_batch(self, parsed_calls: list[tuple[str, str, dict | None, str | None]]) -> list[dict]:
        """
        Execute a batch of tool calls:
          - If >=2 calls are all in READ_ONLY_TOOLS, execute concurrently with ThreadPoolExecutor
            while preserving deterministic result ordering.
          - Otherwise execute sequentially to preserve side-effect ordering.
        """
        valid_names = [fn for _, fn, args, err in parsed_calls if err is None]
        can_parallel = (
            len(valid_names) >= 2
            and all(fn in tools.READ_ONLY_TOOLS for fn in valid_names)
        )

        if self.telemetry:
            self.telemetry.record_tool_calls(self.name, len(parsed_calls), parallel=can_parallel)

        if can_parallel:
            log.info(f"[{self.name}] Executing {len(parsed_calls)} read-only tools in parallel...")

            def run_one(item):
                tc_id, fn_name, fn_args, parse_err = item
                if parse_err:
                    return {"role": "tool", "tool_call_id": tc_id, "content": parse_err}
                self._emit("tool.start", {"tool": fn_name, "id": tc_id, "args": fn_args or {}, "parallel": True})
                res = self._dispatch(fn_name, fn_args or {})
                self._emit("tool.result", {
                    "id": tc_id, "tool": fn_name,
                    "args": fn_args or {},
                    "result": _tool_excerpt(str(res)),
                    "is_error": str(res).startswith("[error]"),
                    "parallel": True,
                })
                return {"role": "tool", "tool_call_id": tc_id, "content": res}

            max_workers = min(config.MAX_PARALLEL_TOOLS, len(parsed_calls))
            with ThreadPoolExecutor(max_workers=max_workers) as pool:
                futures = [pool.submit(copy_context().run, run_one, item) for item in parsed_calls]
                return [future.result() for future in futures]

        results = []
        for tc_id, fn_name, fn_args, parse_err in parsed_calls:
            if parse_err:
                results.append({"role": "tool", "tool_call_id": tc_id, "content": parse_err})
                continue
            log.info(f"[{self.name}] tool: {fn_name}({_truncate(str(fn_args), 120)})")
            self._emit("tool.start", {"tool": fn_name, "id": tc_id, "args": fn_args or {}, "parallel": False})
            res = self._dispatch(fn_name, fn_args or {})
            self._emit("tool.result", {
                "id": tc_id, "tool": fn_name,
                "args": fn_args or {},
                "result": _tool_excerpt(str(res)),
                "is_error": str(res).startswith("[error]"),
                "parallel": False,
            })
            results.append({"role": "tool", "tool_call_id": tc_id, "content": res})
        return results

    def _finish_tools(self, state: dict, save, safe_point, durable: bool) -> None:
        pending = state["pending"]
        calls = pending["calls"]
        messages = state["messages"]
        if not durable or (
            pending["next"] == 0
            and all(err or name in tools.READ_ONLY_TOOLS for _, name, _, err in calls)
        ):
            results = self._execute_tool_batch(calls)
            messages.extend(results)
            for call, result in zip(calls, results):
                self._observe_tool(state, call, result["content"])
        else:
            for index in range(pending["next"], len(calls)):
                safe_point()
                cid, name, _, err = calls[index]
                if pending["in_flight"]:
                    messages.append({
                        "role": "tool", "tool_call_id": cid,
                        "content": (
                            f"[interrupted] Outcome of {name} is unknown. Inspect the workspace "
                            "before retrying. The Harness did not replay this call."
                        ),
                    })
                    pending["skip_remaining"] = True
                elif pending["skip_remaining"]:
                    messages.append({
                        "role": "tool", "tool_call_id": cid,
                        "content": "[interrupted] Skipped after an earlier tool with unknown outcome.",
                    })
                else:
                    if not err and name not in tools.READ_ONLY_TOOLS and name != "request_user_input":
                        pending["in_flight"] = True
                        save()
                    results = self._execute_tool_batch([calls[index]])
                    messages.extend(results)
                    self._observe_tool(state, calls[index], results[0]["content"])
                pending.update(next=index + 1, in_flight=False)
                save()

        if self.memory_store and pending["paths"]:
            scoped = self.memory_store.render_scoped_rules(pending["paths"])
            if scoped and scoped not in state["seen_rules"]:
                state["seen_rules"].append(scoped)
                messages.append({"role": "user", "content": scoped})
        if pending["finish_reason"] == "length":
            messages.append({
                "role": "user",
                "content": (
                    "[SYSTEM] Your previous response was truncated at max_tokens. "
                    "Use smaller incremental writes or `edit_file` for surgical updates."
                ),
            })
        state["done"] = pending["finish_reason"] == "stop" and not pending["skip_remaining"]
        state["pending"] = None
        save()

    def _observe_tool(self, state, call, content):
        _, name, args, _ = call
        if name == "quick_verify":
            match = str(content).splitlines()[-1:] == ["=== VERDICT: ALL_GATES_PASSED ==="]
            state["verification"] = {"name": "quick_verify", "passed": match}
        elif name not in tools.READ_ONLY_TOOLS and name not in {"submit_evaluation", "stop_dev_server", "request_user_input"}:
            state.pop("verification", None)
        error = str(content).startswith(("[error]", "[exit_code="))
        signature = [name, json.dumps(args, sort_keys=True, ensure_ascii=False, separators=(",", ":")), error]
        recent = state.setdefault("recent_tools", [])
        recent.append(signature)
        del recent[:-6]

    def run(self, task: str, *, checkpoint: RunCheckpoint | None = None, safe_point=None) -> str:
        self.verification = None
        parent = active_run.get() or self.run_context
        run = parent or RunContext(workspace_path(), {}, self.telemetry, self._injected_client,
                                   self.memory_store, self.on_event)
        gateway = run.gateway or LLMGateway(self._injected_client or get_client(), self.telemetry)
        with bind_run(replace(run, safe_point=safe_point or run.safe_point, gateway=gateway)):
            return self._run(task, checkpoint=checkpoint, safe_point=safe_point or run.safe_point)

    def _run(self, task: str, *, checkpoint: RunCheckpoint | None = None,
            safe_point=None) -> str:
        if safe_point is None:
            def safe_point():
                pass
        previous = checkpoint.data.get("agent") if checkpoint else None
        state = deepcopy(previous) if previous else {
            "messages": [
                {"role": "system", "content": self.system_prompt},
                {"role": "user", "pinned": True, "content": task},
            ],
            "step": 0, "last_text": "", "pending": None, "done": False,
            "seen_rules": [],
        }

        def save():
            if checkpoint:
                checkpoint.save(agent=state, metrics=self.telemetry.snapshot() if self.telemetry else {})
            elif active_run.get().persist:
                active_run.get().persist()

        if not previous:
            save()

        gateway = active_run.get().gateway
        round_num = checkpoint.data.get("round", 1) if checkpoint else 1
        allowed_tools = None
        if self.tool_schemas is not None:
            allowed_tools = {
                schema["function"]["name"] for schema in self.tool_schemas + self.extra_tool_schemas
            }

        def report_usage(response, role):
            self._emit("model.usage", {
                "model": getattr(response, "model", ""),
                "reportedModel": getattr(response, "reported_model", False),
                "role": role,
                "finish": getattr(response,"finish_reason",None),
                "tools": [tc.function.name for tc in (getattr(response,"tool_calls",None) or [])],
                "reasoning": getattr(response,"reasoning_tokens",0),
                "output": response.usage[1] if response.usage else None,
                "input": response.usage[0] if response.usage else None,
                "cached": response.usage[2] if response.usage and response.reports_cache else None,
                "ttft": response.ttft_ms,
            })

        def summarize(messages):
            with span("compaction", role=self.name):
                result = gateway.complete("summarizer", messages, safe_point=safe_point)
            report_usage(result, "summarizer")
            return result.text or ""

        started_at = time.time()
        session_steps = 0
        wall_limit = config.MAX_AGENT_MINUTES * 60
        sent_messages = None

        while not state["done"]:
            safe_point()
            if state["pending"]:
                run = active_run.get()
                with span("turn.tools", role=self.name, step=state["step"]), bind_run(
                        replace(run, persist=save if checkpoint else run.persist)):
                    self._finish_tools(state, save, safe_point, checkpoint is not None)
                continue
            if self.poll_steer is not None:
                steers = self.poll_steer() or []
                for steer_msg in steers:
                    if steer_msg:
                        state["messages"].append({
                            "role": "user",
                            "content": f"[USER STEER] {steer_msg}",
                        })
                        self._emit("agent.steered", {"message": steer_msg})
                        save()
            recent = state.get("recent_tools", [])
            if len(recent) >= 5 and recent[-1][2] and len({tuple(x) for x in recent[-5:]}) == 1:
                state["recent_tools"] = []
                save()
                raise RunPaused(f"{self.name}: five repeated tool errors. Inspect the last tool result before resuming.")
            if len(recent) >= 3 and recent[-1][2] and len({tuple(x) for x in recent[-3:]}) == 1:
                if state.get("loop_warning_step") != state["step"]:
                    state["messages"].append({"role": "user", "content":
                        "[SYSTEM] Loop detected. Inspect the error and change approach before retrying."})
                    state["loop_warning_step"] = state["step"]
                    save()
            iteration_limit = setting("MAX_AGENT_ITERATIONS")
            if iteration_limit > 0 and session_steps >= iteration_limit:
                if checkpoint:
                    raise RunPaused(
                        f"{self.name} paused after {session_steps} iterations "
                        f"(MAX_AGENT_ITERATIONS={iteration_limit}, total_steps={state['step']})."
                    )
                break
            if iteration_limit > 2 and session_steps == iteration_limit - 2 and not state.get("wrap_up_notice"):
                state["messages"].append({"role": "user", "content":
                    "[SYSTEM] Two interactions remain. Verify the result, then report what is still unfinished."})
                state["wrap_up_notice"] = True
            if wall_limit and time.time() - started_at > wall_limit:
                if checkpoint:
                    raise RunPaused(f"{self.name} reached MAX_AGENT_MINUTES={config.MAX_AGENT_MINUTES}.")
                log.warning(f"[{self.name}] Wall-clock limit ({config.MAX_AGENT_MINUTES} min) reached.")
                break

            if self.telemetry:
                self.telemetry.check_budget()

            messages = state["messages"]
            if setting("ENABLE_OBSERVATION_MASKING"):
                messages, masked = context.batch_mask_observations(
                    messages, workspace_path(), config.MASK_HIGH_WATERMARK, config.MASK_LOW_WATERMARK)
                if masked and self.telemetry:
                    self.telemetry.record_context_event(self.name, "mask", masked)

            # --- Stage 2 & 3: Context lifecycle check ---
            token_count = context.count_tokens(messages)
            log.info(f"[{self.name}] iteration={state['step'] + 1}  tokens≈{token_count}")
            self._emit("agent.step", {"iteration": state["step"] + 1, "tokens": token_count})

            verified = bool((state.get("verification") or {}).get("passed"))
            if token_count > config.RESET_THRESHOLD or context.detect_anxiety(
                    messages, enabled=setting("ENABLE_ANXIETY_DETECTION"), verified=verified):
                reason = "anxiety detected" if token_count <= config.RESET_THRESHOLD else f"tokens {token_count} > threshold"
                log.warning(f"[{self.name}] Context reset triggered ({reason}). Writing checkpoint...")
                summary = context.create_checkpoint(messages, summarize, workspace_path())
                messages = context.restore_from_checkpoint(summary, self.system_prompt, workspace_path())
                if self.telemetry:
                    self.telemetry.record_context_event(self.name, "reset", 1)
            elif token_count > config.COMPRESS_THRESHOLD:
                log.info(f"[{self.name}] Compacting context (role={self.name})...")
                messages = context.compact_messages(
                    messages, summarize, role=self.name
                )
                if self.telemetry:
                    self.telemetry.record_context_event(self.name, "compact", 1)

            state["messages"] = messages
            save()
            safe_point()
            if self.telemetry:
                self.telemetry.check_budget()

            # Strip internal metadata key ("pinned") before calling OpenAI-compatible API
            wire_messages = [
                {k: v for k, v in m.items() if k != "pinned"}
                for m in messages
            ]
            stability = context.common_prefix_ratio(sent_messages or [], wire_messages)
            if sent_messages is not None:
                self._emit("context.prefix", {"lcp_ratio": stability})
                if stability < 1.0 and self.telemetry:
                    self.telemetry.record_context_event(self.name, "prefix_break", 1)
            sent_messages = wire_messages

            schemas = []
            if self.use_tools:
                schemas = self.tool_schemas if self.tool_schemas is not None else tools.TOOL_SCHEMAS
                schemas = schemas + self.extra_tool_schemas

            try:
                with span("turn", role=self.name, step=state["step"] + 1):
                    response = gateway.complete(self.name, wire_messages, schemas, safe_point=safe_point,
                        delta=lambda text: self._emit("agent.delta", {"content": text, "step": state["step"] + 1}),
                        lcp=stability, round_num=round_num)
                report_usage(response, self.name)
                state.pop("emergency_compaction", None)
            except ContextLengthError:
                if state.get("emergency_compaction"):
                    raise
                summary = context.create_checkpoint(messages, summarize, workspace_path())
                state["messages"] = context.restore_from_checkpoint(summary, self.system_prompt, workspace_path())
                state["emergency_compaction"] = True
                save()
                continue

            if self.telemetry:
                self._emit("telemetry.update", {"metrics": self.telemetry.snapshot()})

            state["step"] += 1
            session_steps += 1
            msg = response

            assistant_msg = {"role": "assistant", "content": msg.text}
            if msg.tool_calls:
                assistant_msg["tool_calls"] = [
                    {
                        "id": tc.id,
                        "type": "function",
                        "function": {
                            "name": tc.function.name,
                            "arguments": tc.function.arguments,
                        },
                    }
                    for tc in msg.tool_calls
                ]
            messages.append(assistant_msg)

            if msg.text:
                state["last_text"] = msg.text
                log.info(f"[{self.name}] assistant: {msg.text[:200]}...")
                self._emit("agent.message", {
                    "model": getattr(response, "model", ""),
                    "reportedModel": getattr(response, "reported_model", False),
                    "content": msg.text,
                    "has_tool_calls": bool(msg.tool_calls),
                    "step": state["step"],
                })

            if not msg.tool_calls:
                log.info(f"[{self.name}] Finished (no more tool calls).")
                state["done"] = response.finish_reason == "stop"
                save()
                if state["done"]:
                    break
                raise RunPaused(f"{self.name}: model ended without a complete response ({response.finish_reason}).")

            # Parse tool calls & track touched paths for glob-scoped memory rules
            parsed_calls = []
            touched_paths: list[str] = []
            for tc in msg.tool_calls:
                fn_name = tc.function.name
                if allowed_tools is not None and fn_name not in allowed_tools:
                    parsed_calls.append((tc.id, fn_name, None, "[error] Tool unavailable for this task."))
                    continue
                try:
                    fn_args = json.loads(tc.function.arguments)
                    if not isinstance(fn_args, dict):
                        parsed_calls.append((tc.id, fn_name, None, "[error] Tool arguments must be a JSON object."))
                        continue
                    if isinstance(fn_args.get("path"), str):
                        touched_paths.append(fn_args["path"])
                    parsed_calls.append((tc.id, fn_name, fn_args, None))
                except json.JSONDecodeError:
                    err_msg = f"[error] Invalid JSON arguments: {tc.function.arguments[:200]}"
                    parsed_calls.append((tc.id, fn_name, None, err_msg))

            # Never execute a precomputed action alongside a question. The next
            # model turn must first see the answer, even for a resumed checkpoint.
            if any(name == "request_user_input" and not err for _, name, _, err in parsed_calls):
                parsed_calls = [
                    call if call[1] == "request_user_input" else
                    (call[0], call[1], None, "[skipped] Reconsider this action after the user's answer.")
                    for call in parsed_calls
                ]
                touched_paths = []
            state["pending"] = {
                "calls": parsed_calls, "paths": touched_paths,
                "finish_reason": response.finish_reason, "next": 0,
                "in_flight": False, "skip_remaining": False,
            }
            save()

        if self.name.startswith("sub_") and not state["done"] and active_run.get().settings.get("DESKTOP"):
            raise ValueError("子任务达到轮数限制，未生成完整结果")
        self.verification = state.get("verification")
        return state["last_text"]


def _tool_excerpt(s: str) -> str:
    # Keep the failing assertion or final diagnostic as well as the exit prefix.
    return s if len(s)<=3600 else s[:1200]+"\n… 中间内容已截断 …\n"+s[-2300:]


def _truncate(s: str, n: int) -> str:
    return s[:n] + "..." if len(s) > n else s
