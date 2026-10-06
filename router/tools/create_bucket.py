"""Creates the payload bucket if it is not there, waiting for the storage server to come up.

Run once before the proxy and the worker start (see compose.yaml). Reads the same settings they do:
AMBIENT_PAYLOAD_S3 and AMBIENT_S3_*.
"""

import sys
import time

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from ambient_work_callback.settings import Settings


def main(attempts: int = 60, pause: float = 2.0) -> int:
    settings = Settings.from_env()
    if not settings.payload_s3:
        print("AMBIENT_PAYLOAD_S3 is not set; nothing to create")
        return 0
    bucket = settings.payload_s3.removeprefix("s3://").split("/", 1)[0]
    client = boto3.client(
        "s3",
        endpoint_url=settings.s3_endpoint,
        region_name=settings.s3_region or "us-east-1",
        aws_access_key_id=settings.s3_access_key_id,
        aws_secret_access_key=settings.s3_secret_access_key,
    )
    error: Exception | None = None
    for _ in range(attempts):
        try:
            if bucket in [b["Name"] for b in client.list_buckets().get("Buckets", [])]:
                print(f"bucket {bucket} exists")
                return 0
            client.create_bucket(Bucket=bucket)
            print(f"created bucket {bucket}")
            return 0
        except (BotoCoreError, ClientError) as err:
            error = err
            time.sleep(pause)
    print(f"could not reach the storage server: {error}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
