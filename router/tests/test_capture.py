"""Capture: finished calls reach the stream and staging, and nothing the callback does can hurt a request."""

import asyncio
import gzip
import json
import time
from pathlib import Path

import pytest

from ambiently_callback import BucketStager, DirectoryStager, Settings
from helpers import PLANTED, claude_code_kwargs, make_logger

async def test_success_event_lands_on_the_stream_with_inline_payload(tmp_path):
    logger, redis = make_logger(tmp_path)
    await logger.async_log_success_event(claude_code_kwargs(), None, None, None)
    await logger.flush()
    assert len(redis.entries) == 1
    entry = redis.entries[0]
    assert entry["v"] == 1 and entry["payload_ref"] is None
    assert entry["payload"]["request"]["model"] == "claude-sonnet-5-5"
    assert logger.stats.as_dict() == {"enqueued": 1, "written": 1, "buffered": 0, "replayed": 0, "dropped": 0, "errors": 0, "skipped": 0, "redacted": 0, "withheld": 0}


async def test_payload_goes_to_storage_when_a_directory_is_configured(tmp_path):
    logger, redis = make_logger(tmp_path, stager=DirectoryStager(tmp_path / "payloads"))
    await logger.async_log_success_event(claude_code_kwargs(), None, None, None)
    await logger.flush()
    entry = redis.entries[0]
    assert "payload" not in entry
    path = entry["payload_ref"].removeprefix("file://")
    # Only staged: the worker stores what the call added and removes this copy.
    assert path.startswith(str((tmp_path / "payloads" / "staging").resolve()))
    with gzip.open(path, "rt") as f:
        assert json.load(f)["request"]["model"] == "claude-sonnet-5-5"


async def test_payload_is_staged_in_a_bucket_when_one_is_configured(tmp_path):
    import boto3
    from moto import mock_aws

    with mock_aws():
        client = boto3.client("s3", region_name="us-east-1", aws_access_key_id="test", aws_secret_access_key="test")
        client.create_bucket(Bucket="ambient-payloads")
        logger, redis = make_logger(tmp_path, stager=BucketStager(client=client, name="ambient-payloads", prefix="prod/"))
        kwargs = claude_code_kwargs()
        kwargs["litellm_params"]["proxy_server_request"]["body"]["messages"][0]["content"] = f"deploy with {PLANTED}"
        await logger.async_log_success_event(kwargs, None, None, None)
        await logger.flush()
        entry = redis.entries[0]
        assert "payload" not in entry and not list(tmp_path.rglob("*.json.gz"))
        assert entry["payload_ref"].startswith("s3://ambient-payloads/prod/staging/") and entry["payload_ref"].endswith("/call-1.json.gz")
        body = client.get_object(Bucket="ambient-payloads", Key=entry["payload_ref"].removeprefix("s3://ambient-payloads/"))["Body"].read()
        stored = json.loads(gzip.decompress(body))
        assert stored["request"]["messages"][0]["content"] == "deploy with [REDACTED:github-token]"


def test_a_bucket_url_carries_its_prefix():
    bucket = BucketStager.from_url("s3://ambient-payloads/prod/eu", endpoint="http://localhost:9000", region=None, access_key="k", secret_key="s")
    assert (bucket.name, bucket.prefix) == ("ambient-payloads", "prod/eu/")
    assert BucketStager.from_url("s3://ambient-payloads", None, None, "k", "s").prefix == ""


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


def test_settings_choose_where_bodies_are_staged(tmp_path):
    assert Settings.from_env({}).stager() is None
    assert Settings.from_env({"AMBIENT_PAYLOAD_DIR": "  "}).stager() is None
    # A relative directory starts at the repository root, wherever the proxy was started.
    assert Settings.from_env({"AMBIENT_PAYLOAD_DIR": "var/payloads"}).payload_dir == Path(__file__).resolve().parents[2] / "var/payloads"
    directory = Settings.from_env({"AMBIENT_PAYLOAD_DIR": str(tmp_path), "AMBIENT_STREAM": "ambient:test", "AMBIENT_CALLBACK_METRICS_PORT": "9464"})
    assert isinstance(directory.stager(), DirectoryStager) and (directory.stream, directory.metrics_port) == ("ambient:test", 9464)
    # A bucket wins over a directory.
    both = Settings.from_env({"AMBIENT_PAYLOAD_DIR": str(tmp_path), "AMBIENT_PAYLOAD_S3": "s3://b/p", "AMBIENT_S3_ACCESS_KEY_ID": "k", "AMBIENT_S3_SECRET_ACCESS_KEY": "s"})
    stager = both.stager()
    assert isinstance(stager, BucketStager) and (stager.name, stager.prefix) == ("b", "p/")
