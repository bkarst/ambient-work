"""The LiteLLM custom callback (spec § Capture pipeline, step 3).

It fails open: nothing it does may raise into, or delay, a model request. On the request path it only
puts references on an in-memory queue; a background task encodes, stores and ships them.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from typing import Any

from . import metrics
from .record import build_record, is_model_call
from .redact import redact, redact_text
from .settings import Settings
from .sink import Sink, Stats

try:
    from litellm.integrations.custom_logger import CustomLogger
except Exception:  # litellm is absent in unit tests of the sink and record builder

    class CustomLogger:  # type: ignore[no-redef]
        pass


class AmbientWorkLogger(CustomLogger):
    def __init__(self, sink: Sink, queue_size: int = 10_000) -> None:
        super().__init__()
        self.sink = sink
        self._queue_size = queue_size
        self._queue: asyncio.Queue | None = None
        self._task: asyncio.Task | None = None

    @classmethod
    def from_env(cls) -> "AmbientWorkLogger":
        import redis.asyncio as redis

        settings = Settings.from_env()
        sink = Sink(
            redis=redis.from_url(settings.redis_url, socket_timeout=2, socket_connect_timeout=2),
            stream=settings.stream,
            stager=settings.stager(),
            buffer_path=settings.state_dir / "buffer.jsonl",
        )
        logger = cls(sink)
        logger._start_metrics(settings.metrics_port)
        return logger

    def _start_metrics(self, port: int) -> None:
        """Checks the LiteLLM release and serves /metrics. Neither may stop the proxy from starting."""
        try:
            version = metrics.litellm_version()
            if not metrics.litellm_supported(version):
                low, high = (".".join(map(str, v)) for v in metrics.SUPPORTED_LITELLM)
                logging.getLogger("ambient_work").warning(
                    "LiteLLM %s is outside the range the Ambient Work callback is tested against (>=%s,<%s); capture may be incomplete", version, low, high
                )
            if port:
                metrics.serve(port, lambda: self.metrics_text(version))
        except Exception:
            self.sink.stats.errors += 1

    def metrics_text(self, version: str | None = None) -> str:
        try:
            buffer_bytes = self.sink.buffer_path.stat().st_size
        except OSError:
            buffer_bytes = 0
        return metrics.render(self.sink.stats.as_dict(), self._queue.qsize() if self._queue else 0, buffer_bytes, version or metrics.litellm_version())

    @property
    def stats(self) -> Stats:
        return self.sink.stats

    # -- request path ---------------------------------------------------------------------------

    def _enqueue(self, kwargs: Any, response_obj: Any, start_time: Any, end_time: Any, status: str) -> None:
        try:
            if self._queue is None:
                self._queue = asyncio.Queue(maxsize=self._queue_size)
            if self._task is None or self._task.done():
                self._task = asyncio.get_running_loop().create_task(self._drain())
            self._queue.put_nowait((kwargs, response_obj, start_time, end_time, status))
            self.sink.stats.enqueued += 1
        except asyncio.QueueFull:
            self.sink.stats.dropped += 1
        except Exception:
            self.sink.stats.errors += 1

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        self._enqueue(kwargs, response_obj, start_time, end_time, "success")

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):
        self._enqueue(kwargs, response_obj, start_time, end_time, "failure")

    async def async_post_call_failure_hook(self, request_data, original_exception, user_api_key_dict, traceback_str=None):
        """Records a pass-through request the upstream rejected, such as a 429 at a plan's usage limit.

        LiteLLM reports those here only. Failures on its own routes also arrive at
        async_log_failure_event, so they are left to it.
        """
        try:
            if request_data.get("call_type") == "pass_through_endpoint":
                kwargs = {
                    "litellm_call_id": request_data.get("litellm_call_id"),
                    "call_type": "pass_through_endpoint",
                    "model": request_data.get("model"),
                    "custom_llm_provider": request_data.get("custom_llm_provider"),
                    "litellm_params": request_data.get("litellm_params"),
                    "exception": original_exception,
                }
                now = datetime.now()
                started = getattr(request_data.get("litellm_logging_obj"), "start_time", None) or now
                self._enqueue(kwargs, None, started, now, "failure")
        except Exception:
            self.sink.stats.errors += 1
        return None

    # -- background -----------------------------------------------------------------------------

    def _encode(self, item: tuple) -> str | None:
        """The record as a stream line; "" for traffic that is not a model call; None if unusable."""
        kwargs, response_obj, start_time, end_time, status = item
        if not is_model_call(kwargs):
            return ""
        record, payload = build_record(kwargs, response_obj, start_time, end_time, status)
        if not record["call_id"]:
            return None
        return self.sink.encode(record, self._redact(record, payload))

    def _redact(self, record: dict, payload: dict) -> dict | None:
        """Masks secrets before anything is stored or queued.

        Tracking fails open but privacy fails closed: bodies that could not be checked are withheld,
        and the call is still counted from its record.
        """
        try:
            masked, found = redact(payload)
            if record.get("error"):
                record["error"], in_error = redact_text(record["error"])
                found += in_error
            self.sink.stats.redacted += found
            return masked
        except Exception:
            record["error"] = None
            self.sink.stats.withheld += 1
            return None

    async def _drain(self) -> None:
        assert self._queue is not None
        while True:
            item = await self._queue.get()
            try:
                line = await asyncio.to_thread(self._encode, item)
                if line is None:
                    self.sink.stats.errors += 1
                elif line == "":
                    self.sink.stats.skipped += 1
                else:
                    await self.sink.write(line)
            except Exception:
                self.sink.stats.errors += 1
            finally:
                self._queue.task_done()

    async def flush(self) -> None:
        """Waits until everything enqueued so far has been written or buffered."""
        if self._queue is not None:
            await self._queue.join()
