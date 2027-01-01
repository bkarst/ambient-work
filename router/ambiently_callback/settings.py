"""The callback's settings, read from the environment once when the proxy loads it.

router/dev-proxy.sh fills it from config.env (committed) and .env (secrets, which wins). Names are
prefixed AMBIENT_ because LiteLLM loads the same .env file and takes bare names such as DATABASE_URL or
AWS_* for itself.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

from .staging import BucketStager, DirectoryStager, Stager

REPO = Path(__file__).resolve().parents[2]


@dataclass(frozen=True)
class Settings:
    redis_url: str = "redis://localhost:6379"
    # Redis Stream the worker reads call records from.
    stream: str = "ambient:calls"
    # Where bodies are staged: a bucket (s3://bucket/prefix) wins over a directory. With neither,
    # bodies travel inline in the record and nothing touches storage.
    payload_s3: str | None = None
    payload_dir: Path | None = None
    s3_endpoint: str | None = None
    s3_region: str | None = None
    s3_access_key_id: str | None = None
    s3_secret_access_key: str | None = None
    # Holds the disk buffer for records the stream could not take.
    state_dir: Path = Path("/tmp/ambient-work")
    # 0 serves no metrics.
    metrics_port: int = 0

    @classmethod
    def from_env(cls, env: Mapping[str, str] = os.environ) -> "Settings":
        def text(name: str) -> str | None:
            return (env.get(name) or "").strip() or None

        return cls(
            redis_url=text("AMBIENT_REDIS_URL") or cls.redis_url,
            stream=text("AMBIENT_STREAM") or cls.stream,
            payload_s3=text("AMBIENT_PAYLOAD_S3"),
            # A relative path starts at the repository root, as in the worker's config.ts: the two must agree.
            payload_dir=REPO / text("AMBIENT_PAYLOAD_DIR") if text("AMBIENT_PAYLOAD_DIR") else None,
            s3_endpoint=text("AMBIENT_S3_ENDPOINT"),
            s3_region=text("AMBIENT_S3_REGION"),
            s3_access_key_id=text("AMBIENT_S3_ACCESS_KEY_ID"),
            s3_secret_access_key=text("AMBIENT_S3_SECRET_ACCESS_KEY"),
            state_dir=Path(text("AMBIENT_STATE_DIR") or cls.state_dir),
            metrics_port=int(text("AMBIENT_CALLBACK_METRICS_PORT") or 0),
        )

    def stager(self) -> Stager | None:
        if self.payload_s3:
            return BucketStager.from_url(self.payload_s3, self.s3_endpoint, self.s3_region, self.s3_access_key_id, self.s3_secret_access_key)
        return DirectoryStager(self.payload_dir) if self.payload_dir else None
