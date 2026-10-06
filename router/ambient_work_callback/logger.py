"""The LiteLLM custom callback (spec § Capture pipeline, step 3).

It fails open: nothing it does may raise into, or delay, a model request. On the request path it only
puts references on an in-memory queue; a background task encodes, stores and ships them.
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Any

from .record import build_record, is_model_call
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

        payload_dir = os.environ.get("AMBIENT_PAYLOAD_DIR")
        state_dir = Path(os.environ.get("AMBIENT_STATE_DIR", "/tmp/ambient-work"))
        sink = Sink(
            redis=redis.from_url(os.environ.get("AMBIENT_REDIS_URL", "redis://localhost:6379"), socket_timeout=2, socket_connect_timeout=2),
            stream=os.environ.get("AMBIENT_STREAM", "ambient:calls"),
            payload_dir=Path(payload_dir) if payload_dir else None,
            buffer_path=state_dir / "buffer.jsonl",
        )
        return cls(sink)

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

    # -- background -----------------------------------------------------------------------------

    def _encode(self, item: tuple) -> str | None:
        """The record as a stream line; "" for traffic that is not a model call; None if unusable."""
        kwargs, response_obj, start_time, end_time, status = item
        if not is_model_call(kwargs):
            return ""
        record, payload = build_record(kwargs, response_obj, start_time, end_time, status)
        if not record["call_id"]:
            return None
        return self.sink.encode(record, payload)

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
