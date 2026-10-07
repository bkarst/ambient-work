"""A stand-in model provider for local development and the capture spike.

Speaks just enough of the Anthropic Messages API and the OpenAI Responses API, streaming and not,
for Claude Code- and Codex-shaped requests to complete through the proxy without a real provider.

On Messages it can also ask for one tool call: a newest user message containing `STUB_RUN: <command>`
gets back a call to the harness's shell tool (`bash` or `Bash`) that runs the command, and the next
request, carrying its result, gets the usual reply. The weekly compatibility run uses it
(deploy/compat-opencode.sh) to see a harness's tool results and exit codes through the router.

    python dev/stub_provider.py [port]
"""

import json
import os
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REPLY = "Stub provider reply."


def anthropic_message(model: str, input_tokens: int) -> dict:
    return {
        "id": "msg_stub",
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": [{"type": "text", "text": REPLY}],
        "stop_reason": "end_turn",
        "stop_sequence": None,
        "usage": {
            "input_tokens": max(1, input_tokens // 10),
            "cache_read_input_tokens": input_tokens - max(1, input_tokens // 10),
            "cache_creation_input_tokens": 0,
            "output_tokens": 6,
        },
    }


def scripted_command(body: dict) -> str | None:
    """The command a `STUB_RUN:` prompt asks for, while no tool result has answered it yet."""
    messages = body.get("messages") or []
    if not messages or not isinstance(messages[-1], dict) or messages[-1].get("role") != "user":
        return None
    content = messages[-1].get("content")
    parts = [{"type": "text", "text": content}] if isinstance(content, str) else [c for c in content or [] if isinstance(c, dict)]
    if any(part.get("type") == "tool_result" for part in parts):
        return None
    found = re.search(r"STUB_RUN:\s*(.+?)\s*$", " ".join(str(part.get("text") or "") for part in parts), re.S)
    return found.group(1) if found else None


def shell_tool(body: dict) -> str | None:
    names = [tool.get("name") for tool in body.get("tools") or [] if isinstance(tool, dict)]
    return next((name for name in ("bash", "Bash") if name in names), None)


def anthropic_tool_call(model: str, input_tokens: int, tool: str, command: str) -> dict:
    return {
        **anthropic_message(model, input_tokens),
        "content": [{"type": "tool_use", "id": "toolu_stub_1", "name": tool, "input": {"command": command, "description": "Run the command"}}],
        "stop_reason": "tool_use",
    }


def responses_object(model: str, input_tokens: int) -> dict:
    return {
        "id": "resp_stub",
        "object": "response",
        "created_at": 1790000000,
        "status": "completed",
        "model": model,
        "output": [
            {
                "id": "msg_stub",
                "type": "message",
                "role": "assistant",
                "status": "completed",
                "content": [{"type": "output_text", "text": REPLY, "annotations": []}],
            }
        ],
        "usage": {
            "input_tokens": input_tokens,
            "input_tokens_details": {"cached_tokens": input_tokens - max(1, input_tokens // 10)},
            "output_tokens": 6,
            "output_tokens_details": {"reasoning_tokens": 0},
            "total_tokens": input_tokens + 6,
        },
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # quiet
        pass

    def _json(self, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _sse(self, events: list[tuple[str, dict]]) -> None:
        data = "".join(f"event: {name}\ndata: {json.dumps(body)}\n\n" for name, body in events).encode()
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):  # noqa: N802
        raw = self.rfile.read(int(self.headers.get("content-length") or 0))
        try:
            body = json.loads(raw or b"{}")
        except ValueError:
            body = {}
        model = body.get("model", "stub")
        input_tokens = max(10, len(raw) // 4)
        path = self.path.split("?")[0]

        if path.endswith("/messages"):
            command, tool = scripted_command(body), shell_tool(body)
            if command and tool:
                call = anthropic_tool_call(model, input_tokens, tool, command)
                if not body.get("stream"):
                    return self._json(call)
                block = call["content"][0]
                start = {**call, "content": [], "stop_reason": None, "usage": {**call["usage"], "output_tokens": 1}}
                return self._sse(
                    [
                        ("message_start", {"type": "message_start", "message": start}),
                        ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {**block, "input": {}}}),
                        ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}}),
                        ("content_block_stop", {"type": "content_block_stop", "index": 0}),
                        ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use", "stop_sequence": None}, "usage": {"output_tokens": 12}}),
                        ("message_stop", {"type": "message_stop"}),
                    ]
                )
            message = anthropic_message(model, input_tokens)
            if not body.get("stream"):
                return self._json(message)
            start = {**message, "content": [], "stop_reason": None, "usage": {**message["usage"], "output_tokens": 1}}
            return self._sse(
                [
                    ("message_start", {"type": "message_start", "message": start}),
                    ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
                    ("ping", {"type": "ping"}),
                    ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": REPLY}}),
                    ("content_block_stop", {"type": "content_block_stop", "index": 0}),
                    ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 6}}),
                    ("message_stop", {"type": "message_stop"}),
                ]
            )
        if path.endswith("/responses"):
            response = responses_object(model, input_tokens)
            if not body.get("stream"):
                return self._json(response)
            pending = {**response, "status": "in_progress", "output": [], "usage": None}
            item = response["output"][0]
            return self._sse(
                [
                    ("response.created", {"type": "response.created", "sequence_number": 0, "response": pending}),
                    ("response.output_item.added", {"type": "response.output_item.added", "sequence_number": 1, "output_index": 0, "item": {**item, "status": "in_progress", "content": []}}),
                    ("response.output_text.delta", {"type": "response.output_text.delta", "sequence_number": 2, "item_id": "msg_stub", "output_index": 0, "content_index": 0, "delta": REPLY}),
                    ("response.output_item.done", {"type": "response.output_item.done", "sequence_number": 3, "output_index": 0, "item": item}),
                    ("response.completed", {"type": "response.completed", "sequence_number": 4, "response": response}),
                ]
            )
        if path.endswith("/chat/completions"):
            return self._json(
                {
                    "id": "chatcmpl_stub",
                    "object": "chat.completion",
                    "created": 1790000000,
                    "model": model,
                    "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": REPLY}}],
                    "usage": {"prompt_tokens": input_tokens, "completion_tokens": 6, "total_tokens": input_tokens + 6},
                }
            )
        self.send_response(404)
        self.send_header("content-length", "0")
        self.end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 4010
    # This machine only, unless another container has to reach it.
    host = os.environ.get("STUB_HOST", "127.0.0.1")
    print(f"stub provider on http://{host}:{port}", flush=True)
    ThreadingHTTPServer((host, port), Handler).serve_forever()
