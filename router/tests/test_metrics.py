"""Metrics, and the LiteLLM range the callback is tested against."""

import asyncio
from pathlib import Path

from helpers import claude_code_kwargs, make_logger

async def test_metrics_report_what_the_callback_did(tmp_path):
    import urllib.request

    from ambient_work_callback import metrics

    logger, redis = make_logger(tmp_path)
    await logger.async_log_success_event(claude_code_kwargs(), None, None, None)
    await logger.flush()
    redis.up = False
    await logger.async_log_success_event(claude_code_kwargs("call-2"), None, None, None)
    await logger.flush()

    server = metrics.serve(0, lambda: logger.metrics_text("1.104.0"))
    try:
        port = server.server_address[1]
        res = await asyncio.to_thread(urllib.request.urlopen, f"http://127.0.0.1:{port}/metrics")
        text = res.read().decode()
    finally:
        server.shutdown()
    lines = text.splitlines()
    assert "# TYPE ambient_callback_dropped_total counter" in lines
    assert "ambient_callback_enqueued_total 2" in lines and "ambient_callback_written_total 1" in lines
    assert "ambient_callback_buffered_total 1" in lines and "ambient_callback_dropped_total 0" in lines
    assert "ambient_callback_queue_depth 0" in lines
    assert any(line.startswith("ambient_callback_buffer_bytes ") and int(line.split()[1]) > 0 for line in lines)
    assert 'ambient_callback_litellm_supported{version="1.104.0"} 1' in lines


def test_the_supported_litellm_range_matches_the_pinned_one():
    from ambient_work_callback import metrics

    assert metrics.litellm_supported("1.104.0") and metrics.litellm_supported("1.104.9")
    assert not metrics.litellm_supported("1.103.9") and not metrics.litellm_supported("1.105.0")
    assert not metrics.litellm_supported(None) and not metrics.litellm_supported("nightly")
    # The range in pyproject.toml is the same one.
    pyproject = (Path(__file__).parents[1] / "pyproject.toml").read_text()
    low, high = (".".join(map(str, v)) for v in metrics.SUPPORTED_LITELLM)
    assert f"litellm[proxy]>={low},<{high.rsplit('.', 1)[0]}" in pyproject
    # And the release installed here is inside it.
    assert metrics.litellm_supported(metrics.litellm_version())
