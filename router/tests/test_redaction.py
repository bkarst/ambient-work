"""Redaction: the rules shared with the worker, and that nothing unmasked is stored or queued."""

import gzip
import json
import time
from pathlib import Path

import pytest

from ambient_work_callback import DirectoryStager
from ambient_work_callback.redact import redact, redact_text
from helpers import PLANTED, claude_code_kwargs, make_logger

VECTORS = json.loads((Path(__file__).parents[2] / "packages" / "redaction" / "vectors.json").read_text())["vectors"]


@pytest.mark.parametrize("vector", VECTORS, ids=[v["name"] for v in VECTORS])
def test_redaction_vectors_shared_with_the_worker(vector):
    assert redact_text("".join(vector["input"]))[0] == vector["output"]


def test_redaction_reaches_every_string_and_leaves_keys_and_shape_alone():
    body = {"messages": [{"role": "user", "content": [{"type": "text", "text": f"use {PLANTED} please"}]}], "max_tokens": 5, "token": None}
    masked, found = redact(body)
    assert found == 1 and PLANTED not in json.dumps(masked)
    assert masked["messages"][0]["content"][0] == {"type": "text", "text": "use [REDACTED:github-token] please"}
    assert (masked["max_tokens"], masked["token"]) == (5, None)


def test_redaction_of_a_large_body_stays_fast():
    blob = ("eyJ" + "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo" * 40_000)[:1_500_000]
    started = time.perf_counter()
    redact({"messages": [{"role": "user", "content": blob}]})
    assert time.perf_counter() - started < 2.0


@pytest.mark.parametrize("with_storage", [True, False])
async def test_planted_secrets_never_reach_storage_or_the_queue(tmp_path, with_storage):
    logger, redis = make_logger(tmp_path, stager=DirectoryStager(tmp_path / "payloads") if with_storage else None)
    kwargs = claude_code_kwargs()
    kwargs["litellm_params"]["proxy_server_request"]["body"]["messages"][0]["content"] = f"deploy with {PLANTED}"
    kwargs["standard_logging_object"]["response"] = {"content": [{"type": "text", "text": f"I used {PLANTED}"}]}
    kwargs["standard_logging_object"]["error_str"] = f"upstream said: bad token {PLANTED}"
    await logger.async_log_failure_event(kwargs, None, None, None)
    await logger.flush()
    stored = "".join(gzip.open(p, "rt").read() for p in tmp_path.rglob("*.json.gz"))
    assert PLANTED not in stored + json.dumps(redis.entries)
    assert "[REDACTED:github-token]" in (stored if with_storage else json.dumps(redis.entries))
    assert logger.stats.redacted == 3


async def test_bodies_that_cannot_be_checked_are_withheld_and_the_call_still_counts(tmp_path, monkeypatch):
    import ambient_work_callback.logger as logger_module

    def broken(_payload):
        raise RuntimeError("redaction failed")

    monkeypatch.setattr(logger_module, "redact", broken)
    logger, redis = make_logger(tmp_path, stager=DirectoryStager(tmp_path / "payloads"))
    kwargs = claude_code_kwargs()
    body = kwargs["litellm_params"]["proxy_server_request"]["body"]
    body["messages"][0]["content"] = f"deploy with {PLANTED}"
    account = "4c1d2e3f-0a1b-4c2d-8e3f-5a6b7c8d9e0f"
    body["metadata"] = {"user_id": json.dumps({"account_uuid": account})}
    await logger.async_log_success_event(kwargs, None, None, None)
    await logger.flush()
    [record] = redis.entries
    assert (record["call_id"], record["cost"], record["payload_ref"], record.get("payload")) == ("call-1", 0.0123, None, None)
    # The plan account survives, so the call can still be tied to its person.
    assert record["account_uuid"] == account
    assert not list(tmp_path.rglob("*.json.gz")) and PLANTED not in json.dumps(redis.entries)
    assert (logger.stats.withheld, logger.stats.errors) == (1, 0)
