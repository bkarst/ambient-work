"""Where finished calls go after the callback returns: payload storage and the Redis Stream.

Nothing here runs on the request path. If Redis is down, records spill to a bounded local file and
are replayed when it returns; past the bound they are dropped and counted.
"""

from __future__ import annotations

import gzip
import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol


class StreamClient(Protocol):
    async def xadd(self, name: str, fields: dict, **kwargs: Any) -> Any: ...


@dataclass
class Stats:
    enqueued: int = 0
    written: int = 0
    buffered: int = 0
    replayed: int = 0
    dropped: int = 0
    errors: int = 0
    # Traffic that is not a model call, such as a harness listing models through a pass-through route.
    skipped: int = 0

    def as_dict(self) -> dict[str, int]:
        return dict(self.__dict__)


@dataclass
class Sink:
    redis: StreamClient
    stream: str = "ambient:calls"
    # None keeps bodies inline in the record: no-storage mode (payload retention 0).
    payload_dir: Path | None = None
    buffer_path: Path = Path("/tmp/ambient-work/buffer.jsonl")
    buffer_max_bytes: int = 256 * 1024 * 1024
    stream_max_len: int = 1_000_000
    stats: Stats = field(default_factory=Stats)

    def encode(self, record: dict, payload: dict) -> str:
        """Stores the payload and returns the record as one JSON line. CPU and disk; run off the loop."""
        if self.payload_dir is None:
            record["payload"] = payload
        else:
            day = str(record.get("started_at") or "")[:10] or "undated"
            path = self.payload_dir / day / f"{record['call_id']}.json.gz"
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            with gzip.open(tmp, "wt", encoding="utf-8", compresslevel=5) as f:
                json.dump(payload, f, separators=(",", ":"), default=str)
            os.replace(tmp, path)
            record["payload_ref"] = f"file://{path.resolve()}"
        return json.dumps(record, separators=(",", ":"), default=str)

    async def _xadd(self, line: str) -> None:
        await self.redis.xadd(self.stream, {"data": line}, maxlen=self.stream_max_len, approximate=True)

    async def write(self, line: str) -> None:
        """Sends one encoded record, buffering to disk if the queue is unreachable."""
        try:
            if self.buffer_path.exists():
                # Older records first, so a session's calls stay in order.
                await self.replay()
            await self._xadd(line)
            self.stats.written += 1
        except Exception:
            self._buffer(line)

    def _buffer(self, line: str) -> None:
        try:
            size = self.buffer_path.stat().st_size if self.buffer_path.exists() else 0
            if size + len(line) + 1 > self.buffer_max_bytes:
                self.stats.dropped += 1
                return
            self.buffer_path.parent.mkdir(parents=True, exist_ok=True)
            with open(self.buffer_path, "a", encoding="utf-8") as f:
                f.write(line + "\n")
            self.stats.buffered += 1
        except Exception:
            self.stats.dropped += 1

    async def replay(self) -> int:
        """Drains the disk buffer into the stream. Raises if the queue is still down."""
        if not self.buffer_path.exists():
            return 0
        lines = self.buffer_path.read_text(encoding="utf-8").splitlines()
        sent = 0
        try:
            for line in lines:
                await self._xadd(line)
                sent += 1
        finally:
            # Keep whatever did not make it; the worker is idempotent, so a repeat is harmless.
            rest = lines[sent:]
            if rest:
                self.buffer_path.write_text("\n".join(rest) + "\n", encoding="utf-8")
            else:
                self.buffer_path.unlink(missing_ok=True)
            self.stats.replayed += sent
            self.stats.written += sent
        return sent
