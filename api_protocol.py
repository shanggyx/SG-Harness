"""Provider wire formats for desktop tool calls. No credentials or session storage."""
from __future__ import annotations

import json
from types import SimpleNamespace
from urllib.parse import urlsplit
import time


def endpoint_host(client):
    return urlsplit(str(getattr(client, 'base_url', '') or '')).hostname


def needs_responses(client, model, schemas, messages):
    has_tools = bool(schemas) or any(m.get('role') == 'tool' or m.get('tool_calls') for m in messages)
    return bool(has_tools and endpoint_host(client) == 'api.openai.com' and
                model.lower().startswith(('gpt-6', 'gpt-5', 'o3', 'o4')))


def response_items(messages):
    items = []
    for m in messages:
        role = m['role']
        value = m.get('content')
        if role == 'tool':
            items.append(dict(type='function_call_output', call_id=m['tool_call_id'],
                              output=value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)))
            continue
        if isinstance(value, list):
            parts = []
            for part in value:
                if part['type'] in ('text', 'input_text'):
                    parts.append(dict(type='input_text', text=part['text']))
                elif part['type'] == 'image_url':
                    img = part['image_url']
                    parts.append(dict(type='input_image', image_url=img['url'], detail=img.get('detail', 'auto')))
                else:
                    raise ValueError('此 GPT 工具模型不支持该附件类型，请切换至支持该类型的通道。')
            value = parts
        if value or not m.get('tool_calls'):
            items.append(dict(role=role, content=value or ''))
        for c in m.get('tool_calls') or ():
            fn = c['function']
            items.append(dict(type='function_call', name=fn['name'], call_id=c['id'], arguments=fn['arguments']))
    return items


def via_responses(client, tier, messages, schemas, cap, delta, safe_point, streaming):
    from llm_gateway import IncompleteStream, LLMResponse
    tools = []
    for s in schemas or ():
        if s.get('type') != 'function':
            raise ValueError('此模型的桌面通道仅支持函数工具')
        fn = s['function']
        tools.append(dict(type='function', name=fn['name'], description=fn.get('description', ''),
                          parameters=fn.get('parameters') or dict(type='object', properties={}),
                          strict=bool(fn.get('strict'))))
    request = dict(model=tier.model, store=False, input=response_items(messages),
                   max_output_tokens=cap, tools=tools, stream=streaming)
    if tier.reasoning_effort:
        request['reasoning'] = dict(effort=tier.reasoning_effort)
    start = time.perf_counter()
    first = response = None
    if streaming:
        with client.responses.create(**request) as stream:
            for event in stream:
                if safe_point:
                    safe_point()
                if event.type in ('response.output_text.delta', 'response.function_call_arguments.delta'):
                    if first is None:
                        first = (time.perf_counter() - start)*1000
                    if event.type == 'response.output_text.delta' and delta:
                        delta(event.delta)
                elif event.type in ('response.completed', 'response.incomplete', 'response.failed'):
                    response = event.response
                elif event.type == 'error':
                    raise ValueError('模型处理工具请求失败，未执行工具')
        if response is None:
            raise IncompleteStream('GPT 响应未完整结束，未执行工具')
    else:
        response = client.responses.create(**request)
    done = response.status == 'completed'
    if not done and (response.status != 'incomplete' or
                     getattr(getattr(response, 'incomplete_details', None), 'reason', None) != 'max_output_tokens'):
        raise ValueError('模型未完成本次工具请求，未执行工具')
    calls = []
    for item in response.output:
        if done and item.type == 'function_call':
            if not item.call_id or not item.name or not isinstance(item.arguments, str):
                raise ValueError('工具调用字段不完整')
            calls.append(SimpleNamespace(id=item.call_id, function=SimpleNamespace(name=item.name, arguments=item.arguments)))
    reason = 'length' if not done else 'tool_calls' if calls else 'stop'
    u = response.usage
    cached = getattr(getattr(u, 'input_tokens_details', None), 'cached_tokens', None)
    reasoning = int(getattr(getattr(u, 'output_tokens_details', None), 'reasoning_tokens', 0) or 0)
    usage = (u.input_tokens, u.output_tokens, int(cached or 0)) if u else None
    model = getattr(response, 'model', '') or ''
    return LLMResponse(response.output_text or None, calls, reason, usage, reasoning, first, response.id,
                       cached is not None, model or tier.model, bool(model))


def google_field(call):
    extra = getattr(call, 'extra_content', None)
    google = extra.get('google') if isinstance(extra, dict) else None
    value = google.get('thought_signature') if isinstance(google, dict) else None
    if isinstance(value, str) and 0 < len(value) <= 1024*1024:
        return value


class ToolContinuations:
    """One adapter per run. Relay only the original opaque field to the same Google API."""
    def __init__(self, client):
        self.google = endpoint_host(client) == 'generativelanguage.googleapis.com'
        self._memory = {}

    def remember(self, model, call_id, name, arguments, value):
        if self.google and value and call_id:
            if len(self._memory) >= 128:
                self._memory.pop(next(iter(self._memory)))
            self._memory[(model, call_id, name, arguments)] = value

    def attach(self, model, messages):
        if not self.google or not self._memory:
            return messages
        out = []
        for m in messages:
            if not m.get('tool_calls'):
                out.append(m)
                continue
            calls = []
            for c in m['tool_calls']:
                fn = c['function']
                value = self._memory.get((model, c['id'], fn['name'], fn['arguments']))
                if value:
                    c = dict(c, extra_content={'google': {'thought_signature': value}})
                calls.append(c)
            out.append(dict(m, tool_calls=calls))
        return out
