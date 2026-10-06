"""Pass-through routes (Codex signed in with ChatGPT): LiteLLM neither parses nor prices them."""

import json

from ambient_work_callback import build_record
from helpers import codex_passthrough_kwargs, make_logger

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
    assert set(record["headers"]) == {"x-codex-turn-metadata", "session-id", "thread-id", "originator", "user-agent", "chatgpt-account-id"}
    # The account id identifies the plan user and is kept; the login token and the router key are not.
    assert record["headers"]["chatgpt-account-id"] == "acct-1"
    dumped = json.dumps(record)
    assert "eyJ-chatgpt-token" not in dumped and "sk-dev-lee" not in dumped


async def test_a_passthrough_request_the_upstream_rejected_is_recorded_as_a_failure(tmp_path):
    """LiteLLM reports an upstream error on a pass-through route to the failure hook only."""
    logger, redis = make_logger(tmp_path)
    ok = codex_passthrough_kwargs(call_id="pt-429")
    request_data = {
        **ok["litellm_params"]["proxy_server_request"]["body"],
        "call_type": "pass_through_endpoint",
        "litellm_call_id": "pt-429",
        "litellm_params": ok["litellm_params"],
    }
    error = RuntimeError("Upstream passthrough request failed with status 429: usage_limit_reached")
    assert await logger.async_post_call_failure_hook(request_data, error, None) is None
    # A failure on one of LiteLLM's own routes reaches async_log_failure_event instead.
    await logger.async_post_call_failure_hook({"call_type": "anthropic_messages", "litellm_call_id": "native-1"}, error, None)
    # Whatever the proxy hands over, the hook neither raises nor returns an error to the caller.
    assert await logger.async_post_call_failure_hook(None, error, None) is None
    await logger.flush()
    assert [(e["call_id"], e["status"], e["route"]) for e in redis.entries] == [("pt-429", "failure", "/codex/responses")]
    record = redis.entries[0]
    assert "429" in record["error"] and record["litellm_user_id"] == "user-lee" and record["model"] == "gpt-6-luna"
    assert (record["input_tokens"], record["cost"]) == (0, 0.0)
    assert record["headers"]["session-id"] == "sess-9"
    assert "eyJ-chatgpt-token" not in json.dumps(record)


async def test_passthrough_requests_that_are_not_model_calls_are_skipped(tmp_path):
    logger, redis = make_logger(tmp_path)
    await logger.async_log_success_event(codex_passthrough_kwargs("GET", "models-1"), None, None, None)
    await logger.async_log_success_event(codex_passthrough_kwargs("POST", "resp-1"), None, None, None)
    await logger.flush()
    assert [e["call_id"] for e in redis.entries] == ["resp-1"]
    assert logger.stats.skipped == 1 and logger.stats.errors == 0
