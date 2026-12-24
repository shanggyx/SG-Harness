from pathlib import Path
from unittest import TestCase
from unittest.mock import patch
import json

import httpx
from openai import BadRequestError, OpenAI

import config
from llm_gateway import ContextLengthError, LLMGateway
from telemetry import TelemetryTracker


def chat_stream():
    def choice(delta, finish=None):
        return {"index": 0, "delta": delta, "finish_reason": finish}

    batches = [
        [choice({"role": "assistant", "content": "Opening"})],
        [choice({"content": " file", "tool_calls": [{"index": 0, "id": "call_a", "type": "function",
                  "function": {"name": "read_file", "arguments": '{"path":'}}]})],
        [choice({"tool_calls": [{"index": 0, "function": {"arguments": '"notes.md"}'}}]}, "tool_calls")],
        [],
    ]
    frames = []
    for choices in batches:
        frame = {"id": "test-stream", "object": "chat.completion.chunk", "created": 1, "model": "fixture",
                 "choices": choices, "usage": None}
        if not choices:
            frame["usage"] = {"prompt_tokens": 30, "completion_tokens": 10, "total_tokens": 40,
                              "prompt_tokens_details": {"cached_tokens": 8}}
        frames.append(f"data: {json.dumps(frame)}\n\n")
    return "".join(frames) + "data: [DONE]\n\n"


class GatewayTests(TestCase):
    def client(self, handler):
        http = httpx.Client(transport=httpx.MockTransport(handler))
        client = OpenAI(api_key="fixture", base_url="http://fixture.invalid/v1", max_retries=0, http_client=http)
        self.addCleanup(client.close)
        return client

    def test_stream_assembles_tools_records_usage_and_recovers_429(self):
        requests, deltas = [], []

        def handle(request):
            requests.append(json.loads(request.content))
            if len(requests) == 1:
                return httpx.Response(429, headers={"Retry-After": "0"}, json={"error": {"message": "wait"}})
            return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, content=chat_stream())

        telemetry = TelemetryTracker(Path.cwd())
        gateway = LLMGateway(self.client(handle), telemetry)
        with patch.object(config, "STREAM_LLM", True):
            response = gateway.complete("builder", [{"role": "user", "content": "Inspect a fixture"}], delta=deltas.append)
        self.assertEqual(len(requests), 2)
        self.assertTrue(all(request["stream"] and request["stream_options"]["include_usage"] for request in requests))
        self.assertEqual(response.text, "Opening file")
        self.assertEqual(deltas, ["Opening", " file"])
        self.assertEqual(response.finish_reason, "tool_calls")
        self.assertEqual(response.tool_calls[0].id, "call_a")
        self.assertEqual(json.loads(response.tool_calls[0].function.arguments), {"path": "notes.md"})
        self.assertGreaterEqual(response.ttft_ms, 0)
        self.assertEqual(response.usage, (30, 10, 8))
        self.assertEqual(telemetry.total_tokens, 40)

    def test_only_public_progress_is_forwarded(self):
        from run_context import RunContext, bind_run
        for streaming in (True, False):
            events=[]
            def reply(request):
                if streaming:
                    stream=chat_stream().replace('"content": "Opening"', '"reasoning_content":"private_marker","reasoning_summary":"public summary","content":"Opening"')
                    return httpx.Response(200,headers={"Content-Type":"text/event-stream"},content=stream)
                return httpx.Response(200,json={"choices":[{"index":0,"finish_reason":"stop","message":{
                    "role":"assistant","content":"reply","reasoning_content":"private_marker","reasoning_summary":"public summary"}}]})
            with patch.object(config,"STREAM_LLM",streaming),bind_run(RunContext(Path.cwd(),{},on_event=lambda k,d:events.append((k,d)))):
                LLMGateway(self.client(reply),None).complete("builder",[{"role":"user","content":"fixture"}])
            self.assertNotIn("private_marker",str(events))
            self.assertIn("public summary",str(events))

    def test_compact_deepseek_is_explicit_and_scoped(self):
        from run_context import RunContext,bind_run
        bodies=[]
        def send(request):
            bodies.append(json.loads(request.content))
            return httpx.Response(200,headers={"Content-Type":"text/event-stream"},content=chat_stream())
        for model,compact in [("deepseek-v4-flash",True),("deepseek-v4-flash",False),("other",True)]:
            with bind_run(RunContext(Path.cwd(),dict(MODEL=model,DESKTOP=True,COMPACT_DEEPSEEK=compact))),patch.object(config,"STREAM_LLM",True):
                LLMGateway(self.client(send),None).complete("builder",[dict(role="user",content="hello")])
        self.assertEqual([b.get("thinking") for b in bodies],[{"type":"disabled"},None,None])

    def test_invalid_request_is_not_retried_and_context_limit_is_distinct(self):
        for code, error in (("invalid_request_error", BadRequestError), ("context_length_exceeded", ContextLengthError)):
            with self.subTest(code=code):
                calls = []

                def handle(request):
                    calls.append(request)
                    return httpx.Response(400, json={"error": {"message": "bad request", "code": code}})

                gateway = LLMGateway(self.client(handle), TelemetryTracker())
                with self.assertRaises(error):
                    gateway.complete("builder", [{"role": "user", "content": "fixture"}])
                self.assertEqual(len(calls), 1)
