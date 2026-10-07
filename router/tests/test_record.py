"""The call record: what the callback takes from what LiteLLM hands it, and what it leaves behind."""

import hashlib
import json
from datetime import datetime

import pytest

from ambient_work_callback import build_record
from helpers import claude_code_kwargs

def test_build_record_maps_litellm_fields():
    record, payload = build_record(claude_code_kwargs(), None, None, None, "success")
    assert record["call_id"] == "call-1"
    assert record["route"] == "/v1/messages"
    assert record["model"] == "claude-sonnet-5-5"
    assert record["cost"] == 0.0123
    assert record["key_hash"] == "ab" * 32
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


def test_the_products_own_calls_are_marked_as_overhead():
    kwargs = claude_code_kwargs()
    assert build_record(kwargs, None, None, None, "success")[0]["overhead"] is None
    # LiteLLM mixes its own tags (the user agent) in with the ones the caller sent.
    kwargs["standard_logging_object"]["request_tags"] = ["ambient-work:overhead", "ambient-work:summarizer", "User-Agent: node"]
    assert build_record(kwargs, None, None, None, "success")[0]["overhead"] == "summarizer"
    kwargs["standard_logging_object"]["request_tags"] = ["ambient-work:summarizer", "team-tag"]
    assert build_record(kwargs, None, None, None, "success")[0]["overhead"] is None
    del kwargs["standard_logging_object"]["request_tags"]
    kwargs["litellm_params"]["metadata"]["tags"] = ["ambient-work:overhead"]
    assert build_record(kwargs, None, None, None, "success")[0]["overhead"] == "other"


def test_what_litellm_adds_to_the_body_is_not_stored():
    kwargs = claude_code_kwargs()
    body = kwargs["litellm_params"]["proxy_server_request"]["body"]
    body.update(
        litellm_metadata={"user_api_key": "hash", "requester_ip_address": "10.0.0.7", "user_api_key_user_email": "dana@acme.test"},
        litellm_call_id="call-1",
        metadata={"user_id": '{"account_uuid":"a-1"}', "requester_ip_address": "10.0.0.7", "user_api_key_hash": "hash"},
    )
    _, payload = build_record(kwargs, None, None, None, "success")
    assert set(payload["request"]) == {"model", "messages", "metadata"}
    assert payload["request"]["metadata"] == {"user_id": '{"account_uuid":"a-1"}'}
    assert "10.0.0.7" not in json.dumps(payload) and "dana@acme.test" not in json.dumps(payload)
    # The caller's own copy is untouched: the proxy still needs it.
    assert "litellm_metadata" in body


ACCOUNT = "4c1d2e3f-0a1b-4c2d-8e3f-5a6b7c8d9e0f"


def test_the_plan_account_is_lifted_out_of_the_body():
    kwargs = claude_code_kwargs()
    kwargs["litellm_params"]["proxy_server_request"]["body"]["metadata"] = {
        "user_id": json.dumps({"device_id": "dev", "account_uuid": ACCOUNT, "session_id": "sess-1"})
    }
    assert build_record(kwargs, None, None, None, "success")[0]["account_uuid"] == ACCOUNT


@pytest.mark.parametrize(
    "metadata",
    [None, {}, {"user_id": "user_abc_session_1"}, {"user_id": '{"account_uuid": "drop table"}'}, {"user_id": '["x"]'}, {"user_id": '{"account_uuid": 42}'}],
)
def test_only_a_uuid_is_taken_as_the_plan_account(metadata):
    # The field is the caller's to fill, and the record is not redacted.
    kwargs = claude_code_kwargs()
    if metadata is not None:
        kwargs["litellm_params"]["proxy_server_request"]["body"]["metadata"] = metadata
    assert build_record(kwargs, None, None, None, "success")[0]["account_uuid"] is None


def test_a_key_is_never_recorded_only_its_hash():
    # LiteLLM hashes only keys that start with "sk-"; any other reaches the callback as it is.
    kwargs = claude_code_kwargs()
    kwargs["standard_logging_object"]["metadata"]["user_api_key_hash"] = "awk_personal-key"
    record, _ = build_record(kwargs, None, None, None, "success")
    assert record["key_hash"] == hashlib.sha256(b"awk_personal-key").hexdigest()
    hashed = "a" * 64
    kwargs["standard_logging_object"]["metadata"]["user_api_key_hash"] = hashed
    assert build_record(kwargs, None, None, None, "success")[0]["key_hash"] == hashed


def test_failure_record_carries_the_error_and_naive_datetimes():
    kwargs = {"litellm_call_id": "c2", "exception": RuntimeError("overloaded")}
    record, _ = build_record(kwargs, None, datetime(2026, 10, 5, 12, 0, 0), datetime(2026, 10, 5, 12, 0, 3), "failure")
    assert record["status"] == "failure"
    assert record["error"] == "overloaded"
    assert record["started_at"].endswith("+00:00")
