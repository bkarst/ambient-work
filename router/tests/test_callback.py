import asyncio
import gzip
import json
import time
from datetime import datetime

import pytest

from ambient_work_callback import AmbientWorkLogger, Sink, build_record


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


def test_build_record_maps_litellm_fields():
    record, payload = build_record(claude_code_kwargs(), None, None, None, "success")
    assert record["call_id"] == "call-1"
    assert record["route"] == "/v1/messages"
    assert record["model"] == "claude-sonnet-5-5"
    assert record["cost"] == 0.0123
    assert record["key_hash"] == "hash-abc"
    assert record["litellm_team_id"] == "team-payments"
    # Present only in the proxy metadata, not the standard logging object.
    assert record["litellm_user_id"] == "user-dana"
    assert record["started_at"].startswith("2026-")
    assert payload["request"]["messages"][0]["role"] == "user"
    assert payload["response"]["content"][0]["text"] == "done"


def test_provider_prefix_is_stripped_from_the_model():
    kwargs = claude_code_kwargs()
    kwargs["standard_logging_object"]["model"] = "anthropic/claude-sonnet-5-5"
    record, _ = build_record(kwargs, None, None, None, "success")
    assert (record["model"], record["provider"]) == ("claude-sonnet-5-5", "anthropic")


def test_tokens_split_cached_from_uncached_input():
    record, _ = build_record(claude_code_kwargs(), None, None, None, "success")
    assert (record["input_tokens"], record["cache_read_tokens"], record["cache_write_tokens"], record["output_tokens"]) == (50, 1000, 150, 80)


def test_anthropic_style_usage_is_taken_as_is():
    kwargs = {"litellm_call_id": "c", "standard_logging_object": {"metadata": {"usage_object": {"input_tokens": 40, "output_tokens": 9, "cache_read_input_tokens": 500}}}}
    record, _ = build_record(kwargs, None, None, None, "success")
    assert (record["input_tokens"], record["cache_read_tokens"], record["output_tokens"]) == (40, 500, 9)


def test_credentials_never_leave_the_proxy():
    record, _ = build_record(claude_code_kwargs(), None, None, None, "success")
    assert record["headers"] == {
        "user-agent": "claude-cli/2.4.1 (external, cli)",
        "x-claude-code-session-id": "sess-1",
        "x-claude-code-agent-id": "agent-7",
        "x-task-id": "PAY-142",
    }
    assert "sk-secret" not in json.dumps(record)


def test_opencode_identity_headers_are_kept():
    kwargs = claude_code_kwargs()
    kwargs["litellm_params"]["proxy_server_request"]["headers"] = {
        "user-agent": "opencode/1.18.34 ai-sdk/provider-utils/4.0.40 runtime/bun/1.3.14",
        "authorization": "Bearer sk-secret",
        "x-opencode-session-id": "ses_child",
        "x-opencode-parent-session-id": "ses_parent",
        "x-session-affinity": "ses_child",
    }
    record, _ = build_record(kwargs, None, None, None, "success")
    assert record["headers"] == {
        "user-agent": "opencode/1.18.34 ai-sdk/provider-utils/4.0.40 runtime/bun/1.3.14",
        "x-opencode-session-id": "ses_child",
        "x-opencode-parent-session-id": "ses_parent",
    }


def test_failure_record_carries_the_error_and_naive_datetimes():
    kwargs = {"litellm_call_id": "c2", "exception": RuntimeError("overloaded")}
    record, _ = build_record(kwargs, None, datetime(2026, 10, 5, 12, 0, 0), datetime(2026, 10, 5, 12, 0, 3), "failure")
    assert record["status"] == "failure"
    assert record["error"] == "overloaded"
    assert record["started_at"].endswith("+00:00")


async def test_success_event_lands_on_the_stream_with_inline_payload(tmp_path):
    logger, redis = make_logger(tmp_path)
    await logger.async_log_success_event(claude_code_kwargs(), None, None, None)
    await logger.flush()
    assert len(redis.entries) == 1
    entry = redis.entries[0]
    assert entry["v"] == 1 and entry["payload_ref"] is None
    assert entry["payload"]["request"]["model"] == "claude-sonnet-5-5"
    assert logger.stats.as_dict() == {"enqueued": 1, "written": 1, "buffered": 0, "replayed": 0, "dropped": 0, "errors": 0, "skipped": 0}


async def test_payload_goes_to_storage_when_a_directory_is_configured(tmp_path):
    logger, redis = make_logger(tmp_path, payload_dir=tmp_path / "payloads")
    await logger.async_log_success_event(claude_code_kwargs(), None, None, None)
    await logger.flush()
    entry = redis.entries[0]
    assert "payload" not in entry
    path = entry["payload_ref"].removeprefix("file://")
    with gzip.open(path, "rt") as f:
        assert json.load(f)["request"]["model"] == "claude-sonnet-5-5"


@pytest.mark.parametrize("kwargs", [None, {}, {"litellm_params": "nonsense"}, {"standard_logging_object": 7}])
async def test_fails_open_on_anything_litellm_hands_it(tmp_path, kwargs):
    logger, redis = make_logger(tmp_path)
    await logger.async_log_success_event(kwargs, object(), "not a time", None)
    await logger.async_log_failure_event(kwargs, None, None, None)
    await logger.flush()
    assert redis.entries == []
    assert logger.stats.errors == 2


async def test_buffers_to_disk_while_redis_is_down_then_replays_in_order(tmp_path):
    logger, redis = make_logger(tmp_path)
    redis.up = False
    for i in range(3):
        await logger.async_log_success_event(claude_code_kwargs(f"down-{i}"), None, None, None)
    await logger.flush()
    assert redis.entries == []
    assert logger.stats.buffered == 3 and logger.stats.dropped == 0
    assert (tmp_path / "buffer.jsonl").exists()

    redis.up = True
    await logger.async_log_success_event(claude_code_kwargs("up-0"), None, None, None)
    await logger.flush()
    assert [e["call_id"] for e in redis.entries] == ["down-0", "down-1", "down-2", "up-0"]
    assert not (tmp_path / "buffer.jsonl").exists()
    assert logger.stats.replayed == 3 and logger.stats.written == 4


async def test_drops_and_counts_once_the_disk_buffer_is_full(tmp_path):
    logger, redis = make_logger(tmp_path, buffer_max_bytes=2_000)
    redis.up = False
    for i in range(5):
        await logger.async_log_success_event(claude_code_kwargs(f"c-{i}", body_chars=400), None, None, None)
    await logger.flush()
    assert logger.stats.buffered + logger.stats.dropped == 5
    assert logger.stats.dropped >= 3
    assert (tmp_path / "buffer.jsonl").stat().st_size <= 2_000


async def test_drops_and_counts_when_the_in_memory_queue_is_full(tmp_path):
    logger, redis = make_logger(tmp_path)
    logger._queue_size = 2
    gate = asyncio.Event()
    original = redis.xadd

    async def slow_xadd(*args, **kwargs):
        await gate.wait()
        return await original(*args, **kwargs)

    redis.xadd = slow_xadd
    for i in range(10):
        await logger.async_log_success_event(claude_code_kwargs(f"q-{i}"), None, None, None)
        await asyncio.sleep(0)
    assert logger.stats.dropped > 0
    gate.set()
    await logger.flush()
    assert logger.stats.enqueued + logger.stats.dropped == 10
    assert len(redis.entries) == logger.stats.enqueued


async def test_request_path_work_stays_under_two_milliseconds(tmp_path):
    """The callback only enqueues references, so a large body costs it nothing."""
    logger, _ = make_logger(tmp_path)
    kwargs = claude_code_kwargs(body_chars=2_000_000)
    timings = []
    for i in range(500):
        kwargs = {**kwargs, "litellm_call_id": f"p-{i}"}
        t0 = time.perf_counter()
        await logger.async_log_success_event(kwargs, None, None, None)
        timings.append(time.perf_counter() - t0)
    timings.sort()
    assert timings[int(len(timings) * 0.99)] < 0.002
    await logger.flush()


# -- pass-through routes (Codex signed in with ChatGPT) -------------------------------------------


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


def test_passthrough_record_rebuilds_the_response_and_usage_from_the_raw_stream():
    record, payload = build_record(codex_passthrough_kwargs(), None, None, None, "success")
    assert (record["route"], record["model"], record["provider"]) == ("/codex/responses", "gpt-6-luna", "openai")
    assert (record["input_tokens"], record["cache_read_tokens"], record["output_tokens"]) == (1116, 15104, 30)
    # LiteLLM does not price pass-through calls; the callback applies list prices itself.
    assert 0 < record["cost"] < 1
    assert record["litellm_user_id"] == "user-lee"
    assert payload["response"]["output"][0]["content"][0]["text"] == "it's done"


def test_passthrough_headers_are_read_from_a_headers_object_and_credentials_dropped():
    record, _ = build_record(codex_passthrough_kwargs(), None, None, None, "success")
    assert set(record["headers"]) == {"x-codex-turn-metadata", "session-id", "thread-id", "originator", "user-agent"}
    dumped = json.dumps(record)
    assert "eyJ-chatgpt-token" not in dumped and "acct-1" not in dumped and "sk-dev-lee" not in dumped


async def test_passthrough_requests_that_are_not_model_calls_are_skipped(tmp_path):
    logger, redis = make_logger(tmp_path)
    await logger.async_log_success_event(codex_passthrough_kwargs("GET", "models-1"), None, None, None)
    await logger.async_log_success_event(codex_passthrough_kwargs("POST", "resp-1"), None, None, None)
    await logger.flush()
    assert [e["call_id"] for e in redis.entries] == ["resp-1"]
    assert logger.stats.skipped == 1 and logger.stats.errors == 0
