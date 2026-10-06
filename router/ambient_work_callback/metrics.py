"""Prometheus metrics for the callback (spec § Non-functional requirements, Operability).

Served from a thread of its own inside the proxy process, so a scrape never waits on, or holds up,
a model request. Set AMBIENT_CALLBACK_METRICS_PORT to turn it on; with several proxy workers on one
host only the first can bind the port, and the others carry on without it.
"""

from __future__ import annotations

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable

# The LiteLLM releases the callback is tested against. It leans on LiteLLM internals (the shape of
# standard_logging_object, how pass-through streams and failures reach a callback), so a release
# outside this range may capture less than it should. Keep in step with pyproject.toml.
SUPPORTED_LITELLM = ((1, 104, 0), (1, 105, 0))

_COUNTERS = {
    "enqueued": "Finished calls handed to the callback.",
    "written": "Call records written to the stream.",
    "buffered": "Call records spilled to disk because the stream was unreachable.",
    "replayed": "Buffered call records written to the stream once it came back.",
    "dropped": "Call records lost: the in-memory queue or the disk buffer was full.",
    "errors": "Call records the callback could not build or send.",
    "skipped": "Requests that were not model calls.",
    "redacted": "Secrets masked before storage.",
    "withheld": "Bodies not stored because they could not be checked for secrets.",
}


def litellm_version() -> str | None:
    try:
        from importlib.metadata import version

        return version("litellm")
    except Exception:
        return None


def litellm_supported(version: str | None) -> bool:
    try:
        parts = tuple(int(p) for p in (version or "").split(".")[:3])
    except ValueError:
        return False
    return len(parts) == 3 and SUPPORTED_LITELLM[0] <= parts < SUPPORTED_LITELLM[1]


def render(stats: dict[str, int], queue_depth: int, buffer_bytes: int, version: str | None) -> str:
    lines: list[str] = []
    for name, help_text in _COUNTERS.items():
        metric = f"ambient_callback_{name}_total"
        lines += [f"# HELP {metric} {help_text}", f"# TYPE {metric} counter", f"{metric} {int(stats.get(name, 0))}"]
    gauges = [
        ("ambient_callback_queue_depth", "Finished calls waiting to be encoded and sent.", str(queue_depth)),
        ("ambient_callback_buffer_bytes", "Size of the disk buffer holding records the stream has not taken.", str(buffer_bytes)),
    ]
    for metric, help_text, value in gauges:
        lines += [f"# HELP {metric} {help_text}", f"# TYPE {metric} gauge", f"{metric} {value}"]
    metric = "ambient_callback_litellm_supported"
    lines += [
        f"# HELP {metric} 1 when the running LiteLLM release is one the callback is tested against.",
        f"# TYPE {metric} gauge",
        f'{metric}{{version="{version or "unknown"}"}} {1 if litellm_supported(version) else 0}',
    ]
    return "\n".join(lines) + "\n"


def serve(port: int, text: Callable[[], str]) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):  # quiet
            pass

        def do_GET(self):  # noqa: N802
            if self.path.split("?")[0] != "/metrics":
                self.send_response(404)
                self.send_header("content-length", "0")
                self.end_headers()
                return
            body = text().encode("utf-8")
            self.send_response(200)
            self.send_header("content-type", "text/plain; version=0.0.4; charset=utf-8")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    threading.Thread(target=server.serve_forever, name="ambient-metrics", daemon=True).start()
    return server
