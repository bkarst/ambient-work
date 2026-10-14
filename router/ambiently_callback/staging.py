"""Where the callback stages a call's bodies for the worker to pick up.

Staged copies are whole and short-lived: the worker parses them, stores what the call added under
the org's own key, and removes them (services/worker/src/payload-vault.ts). A directory serves one
machine; a bucket is needed once the worker runs on another.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol


class Stager(Protocol):
    def stage(self, key: str, body: bytes) -> str:
        """Writes one object and returns the pointer the worker reads it by."""
        ...


@dataclass
class DirectoryStager:
    root: Path

    def stage(self, key: str, body: bytes) -> str:
        path = self.root / key
        path.parent.mkdir(parents=True, exist_ok=True)
        # Written beside the target and renamed, so the worker never reads half a file.
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(body)
        os.replace(tmp, path)
        return f"file://{path.resolve()}"


class BucketClient(Protocol):
    def put_object(self, **kwargs: Any) -> Any: ...


@dataclass
class BucketStager:
    """An S3-compatible bucket."""

    client: BucketClient
    name: str
    prefix: str = ""

    @classmethod
    def from_url(cls, url: str, endpoint: str | None, region: str | None, access_key: str | None, secret_key: str | None) -> "BucketStager":
        import boto3  # the `s3` extra; only needed when a bucket is configured

        name, _, prefix = url.removeprefix("s3://").partition("/")
        client = boto3.client(
            "s3",
            endpoint_url=endpoint or None,
            region_name=region or "us-east-1",
            aws_access_key_id=access_key or None,
            aws_secret_access_key=secret_key or None,
        )
        return cls(client=client, name=name, prefix=f"{prefix.strip('/')}/" if prefix.strip("/") else "")

    def stage(self, key: str, body: bytes) -> str:
        self.client.put_object(Bucket=self.name, Key=self.prefix + key, Body=body)
        return f"s3://{self.name}/{self.prefix}{key}"
