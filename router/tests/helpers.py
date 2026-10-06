"""What the callback tests share: a stand-in for Redis and requests shaped like LiteLLM hands them over."""

import json

from ambient_work_callback import AmbientWorkLogger, Sink

# Built from parts so no file here holds a string a secret scanner would flag.
PLANTED = "gh" + "p_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"


class FakeRedis:
    def __init__(self):
        self.up = True
        self.entries: list[dict] = []

    async def xadd(self, name, fields, **kwargs):
        if not self.up:
            raise ConnectionError("redis down")
        self.entries.append(json.loads(fields["data"]))


def claude_code_kwargs(call_id="call-1", body_chars=200):
    return {
        "litellm_call_id": call_id,
        "model": "claude-sonnet-5-5",
        "litellm_params": {
            "metadata": {"user_api_key_user_id": "user-dana"},
            "proxy_server_request": {
                "url": "http://localhost:4000/v1/messages?beta=true",
                "method": "POST",
                "headers": {
                    "Authorization": "Bearer sk-secret",
                    "x-api-key": "sk-secret",
                    "Cookie": "a=b",
                    "User-Agent": "claude-cli/2.4.1 (external, cli)",
                    "X-Claude-Code-Session-Id": "sess-1",
                    "x-claude-code-agent-id": "agent-7",
                    "x-task-id": "PAY-142",
                    "x-forwarded-for": "10.0.0.1",
                },
                "body": {"model": "claude-sonnet-5-5", "messages": [{"role": "user", "content": "x" * body_chars}]},
            },
        },
        "standard_logging_object": {
            "id": call_id,
            "call_type": "anthropic_messages",
            "model": "claude-sonnet-5-5",
            "custom_llm_provider": "anthropic",
            "response_cost": 0.0123,
            "prompt_tokens": 1200,
            "completion_tokens": 80,
            "startTime": 1790000000.0,
            "endTime": 1790000004.5,
            "metadata": {
                "user_api_key_hash": "hash-abc",
                "user_api_key_team_id": "team-payments",
                "usage_object": {
                    "prompt_tokens": 1200,
                    "completion_tokens": 80,
                    "cache_read_input_tokens": 1000,
                    "cache_creation_input_tokens": 150,
                },
            },
            "response": {"content": [{"type": "text", "text": "done"}]},
        },
    }


def make_logger(tmp_path, **sink_kwargs):
    redis = FakeRedis()
    sink = Sink(redis=redis, buffer_path=tmp_path / "buffer.jsonl", **sink_kwargs)
    return AmbientWorkLogger(sink), redis


class HeadersObject:
    """Stands in for starlette.datastructures.Headers, which is not a dict."""

    def __init__(self, data):
        self._data = data

    def items(self):
        return self._data.items()


def codex_passthrough_kwargs(method="POST", call_id="pt-1"):
    events = [
        "event: response.created",
        'data: {"type":"response.created","response":{"id":"resp_1","output":[]}}',
        "event: response.output_item.done",
        'data: {"type":"response.output_item.done","item":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"it\'s done"}]}}',
        "event: response.completed",
        'data: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-6-luna","output":[],"usage":{"input_tokens":16220,"input_tokens_details":{"cached_tokens":15104,"cache_write_tokens":0},"output_tokens":30,"total_tokens":16250}}}',
    ]
    return {
        "litellm_call_id": call_id,
        "call_type": "pass_through_endpoint",
        "model": "gpt-6-luna",
        "litellm_params": {
            "metadata": {"user_api_key_user_id": "user-lee", "user_api_key_team_id": "team-payments", "user_api_key_hash": "h"},
            "proxy_server_request": {
                "url": "http://localhost:4000/codex/responses" if method == "POST" else "http://localhost:4000/codex/models?client_version=0.157.0",
                "method": method,
                "headers": HeadersObject(
                    {
                        "authorization": "Bearer eyJ-chatgpt-token",
                        "chatgpt-account-id": "acct-1",
                        "x-litellm-api-key": "Bearer sk-dev-lee",
                        "x-codex-turn-metadata": '{"session_id":"sess-9","thread_id":"sess-9"}',
                        "session-id": "sess-9",
                        "thread-id": "sess-9",
                        "originator": "codex_exec",
                        "user-agent": "codex_exec/0.157.0",
                    }
                ),
                "body": {"model": "gpt-6-luna", "input": [], "stream": True} if method == "POST" else None,
            },
        },
        "standard_logging_object": {
            "id": call_id,
            "call_type": "pass_through_endpoint",
            "model": "gpt-6-luna" if method == "POST" else "unknown",
            "custom_llm_provider": None,
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "response_cost": 0.0,
            "startTime": 1790000000.0,
            "endTime": 1790000003.0,
            "api_base": "https://chatgpt.com/backend-api/codex/responses",
            "metadata": {"usage_object": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}},
            "response": {"response": f"cannot parse chunks to standard response object. Chunks={events!r}"},
        },
    }
