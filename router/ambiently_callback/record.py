"""Builds the call record the worker consumes from what LiteLLM hands a logging callback.

The record shape is the contract with services/worker/src/record.ts; keep the two in sync.
"""

from __future__ import annotations

import ast
import hashlib
import json
import re
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlparse

RECORD_VERSION = 1

# Only headers the pipeline needs leave the proxy. Credentials never match this list.
_HEADER_NAMES = {
    "user-agent",
    "x-app",
    "originator",
    "session_id",
    "session-id",
    "thread-id",
    "conversation_id",
    "x-task-id",
    "anthropic-version",
    "anthropic-beta",
    # The ChatGPT account a Codex plan session runs on: an identifier, not a credential.
    "chatgpt-account-id",
}
_HEADER_PREFIXES = ("x-claude-code-", "x-codex-", "x-opencode-", "x-ambient-work-")


def filter_headers(headers: Any) -> dict[str, str]:
    out: dict[str, str] = {}
    # A dict on LiteLLM's own routes, a Starlette Headers object on pass-through routes.
    items = getattr(headers, "items", None)
    if not callable(items):
        return out
    for name, value in items():
        key = str(name).lower()
        if key in _HEADER_NAMES or key.startswith(_HEADER_PREFIXES):
            out[key] = str(value)
    return out


def _get(obj: Any, key: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _as_dict(obj: Any) -> Any:
    if obj is None or isinstance(obj, (dict, list, str, int, float, bool)):
        return obj
    for attr in ("model_dump", "dict"):
        fn = getattr(obj, attr, None)
        if callable(fn):
            try:
                return fn()
            except Exception:
                continue
    return str(obj)


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, tz=timezone.utc).isoformat()
    if isinstance(value, datetime):
        # LiteLLM passes naive local datetimes.
        return value.astimezone(timezone.utc).isoformat()
    return str(value)


def _int(value: Any) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def _has_tokens(usage: Any) -> bool:
    return isinstance(usage, dict) and any(_int(usage.get(k)) for k in ("total_tokens", "prompt_tokens", "input_tokens", "output_tokens"))


def token_counts(slo: dict, response: Any) -> dict[str, int]:
    """Uncached input, output, cache-read and cache-write tokens.

    Three usage dialects reach the callback. LiteLLM's own routes report OpenAI chat usage, where
    prompt_tokens includes cached tokens. Anthropic-format usage reports input_tokens that already
    exclude them. Pass-through routes leave LiteLLM's usage at zero, so the counts come from the
    upstream's Responses API usage, whose input_tokens includes cached tokens.
    """
    metadata = slo.get("metadata") or {}
    usage = _as_dict(metadata.get("usage_object"))
    if not _has_tokens(usage):
        usage = _as_dict(_get(response, "usage"))
    if not isinstance(usage, dict):
        usage = {}
    responses_details = _as_dict(usage.get("input_tokens_details"))
    details = _as_dict(usage.get("prompt_tokens_details")) or responses_details or {}
    cache_read = _int(usage.get("cache_read_input_tokens") or _get(details, "cached_tokens"))
    cache_write = _int(
        usage.get("cache_creation_input_tokens") or _get(details, "cache_creation_tokens") or _get(details, "cache_write_tokens")
    )
    output = _int(usage.get("completion_tokens") or usage.get("output_tokens") or slo.get("completion_tokens"))
    if "prompt_tokens" in usage:
        uncached = max(0, _int(usage.get("prompt_tokens")) - cache_read - cache_write)
    elif isinstance(responses_details, dict):
        uncached = max(0, _int(usage.get("input_tokens")) - cache_read - cache_write)
    elif "input_tokens" in usage:
        uncached = _int(usage.get("input_tokens"))
    else:
        uncached = max(0, _int(slo.get("prompt_tokens")) - cache_read - cache_write)
    return {
        "input_tokens": uncached,
        "output_tokens": output,
        "cache_read_tokens": cache_read,
        "cache_write_tokens": cache_write,
    }


_CHUNKS = re.compile(r"Chunks=(\[.*\])\s*$", re.S)
_PROVIDER_BY_HOST = {"chatgpt.com": "openai", "api.openai.com": "openai", "api.anthropic.com": "anthropic"}


def responses_from_sse(lines: list) -> dict | None:
    """Rebuilds a Responses API object from its server-sent event lines."""
    final = None
    items = []
    for line in lines:
        if not isinstance(line, str) or not line.startswith("data:"):
            continue
        try:
            event = json.loads(line[5:].strip())
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        kind = event.get("type")
        if kind == "response.output_item.done" and isinstance(event.get("item"), dict):
            items.append(event["item"])
        elif kind in ("response.completed", "response.incomplete", "response.failed") and isinstance(event.get("response"), dict):
            final = event["response"]
    if final is None:
        return None
    # Codex's upstream leaves `output` empty in the final event; the items arrive one by one.
    return final if final.get("output") else {**final, "output": items}


def passthrough_response(response: Any) -> Any:
    """The upstream's response on a pass-through route, as an object.

    LiteLLM cannot parse streams from an upstream it does not know, and hands callbacks
    {"response": "cannot parse chunks ... Chunks=[<repr of the raw SSE lines>]"} instead.
    """
    text = response.get("response") if isinstance(response, dict) and set(response) == {"response"} else response
    if not isinstance(text, str):
        return response
    match = _CHUNKS.search(text)
    lines = None
    if match:
        try:
            lines = ast.literal_eval(match.group(1))
        except (ValueError, SyntaxError, MemoryError):
            lines = None
    rebuilt = responses_from_sse(lines if isinstance(lines, list) else text.splitlines())
    if rebuilt is not None:
        return rebuilt
    try:
        parsed = json.loads(text)
    except ValueError:
        return response
    return parsed if isinstance(parsed, dict) else response


def list_price(model: Any, tokens: dict[str, int]) -> float:
    """What a call would cost at LiteLLM's list prices. Pass-through routes are not priced by LiteLLM."""
    try:
        import litellm

        info = litellm.model_cost.get(str(model)) or {}
        rate_in = info.get("input_cost_per_token") or 0.0
        return float(
            tokens["input_tokens"] * rate_in
            + tokens["cache_read_tokens"] * (info.get("cache_read_input_token_cost") or rate_in)
            + tokens["cache_write_tokens"] * (info.get("cache_creation_input_token_cost") or rate_in)
            + tokens["output_tokens"] * (info.get("output_cost_per_token") or 0.0)
        )
    except Exception:
        return 0.0


_TAG_PREFIX = "ambient-work:"


def overhead_kind(slo: dict, litellm_params: dict) -> str | None:
    """Which of the product's own clients made the call ("summarizer"), going by its request tags.

    The tags are whatever the caller sent, so the worker trusts this only under the system key.
    """
    tags = slo.get("request_tags") or (litellm_params.get("metadata") or {}).get("tags") or []
    if not isinstance(tags, (list, tuple)):
        return None
    ours = [t[len(_TAG_PREFIX) :] for t in tags if isinstance(t, str) and t.startswith(_TAG_PREFIX)]
    if "overhead" not in ours:
        return None
    return next((t for t in ours if t != "overhead"), "other")


def is_model_call(kwargs: dict) -> bool:
    """False for pass-through traffic that is not a model request, such as Codex listing models."""
    slo = kwargs.get("standard_logging_object") or {}
    if (slo.get("call_type") or kwargs.get("call_type")) != "pass_through_endpoint":
        return True
    request = (kwargs.get("litellm_params") or {}).get("proxy_server_request") or {}
    return str(request.get("method") or "").upper() == "POST" and isinstance(request.get("body"), dict)


_HASH = re.compile(r"[0-9a-f]{64}")


def key_hash(value: Any) -> str | None:
    """The key's SHA-256, as LiteLLM records it. LiteLLM hashes only keys that start with "sk-" and
    passes any other through as it is: a key is never what leaves the proxy."""
    if not value:
        return None
    text = str(value)
    return text if _HASH.fullmatch(text) else hashlib.sha256(text.encode()).hexdigest()


def build_record(
    kwargs: dict, response_obj: Any, start_time: Any, end_time: Any, status: str
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Returns (record, payload). The payload holds the request and response bodies."""
    slo = kwargs.get("standard_logging_object") or {}
    litellm_params = kwargs.get("litellm_params") or {}
    request = litellm_params.get("proxy_server_request") or {}
    metadata = slo.get("metadata") or {}
    proxy_metadata = litellm_params.get("metadata") or {}

    def identity(name: str) -> Any:
        return metadata.get(name) or proxy_metadata.get(name)

    url = request.get("url")
    route = urlparse(str(url)).path if url else proxy_metadata.get("user_api_key_request_route")
    response = slo.get("response")
    if response in (None, "", {}):
        response = _as_dict(response_obj)
    passthrough = (slo.get("call_type") or kwargs.get("call_type")) == "pass_through_endpoint"
    if passthrough:
        response = passthrough_response(response)

    error = None
    if status == "failure":
        error = slo.get("error_str") or str(kwargs.get("exception") or "") or None
        if error:
            error = error[:2000]

    provider = slo.get("custom_llm_provider") or kwargs.get("custom_llm_provider")
    if not provider and passthrough:
        provider = _PROVIDER_BY_HOST.get(urlparse(str(slo.get("api_base") or "")).hostname or "")
    model = slo.get("model") or kwargs.get("model")
    if model and provider and str(model).startswith(f"{provider}/"):
        # The proxy reports wildcard-routed models as "anthropic/claude-…"; keep the bare model name.
        model = str(model)[len(provider) + 1 :]

    tokens = token_counts(slo, response if passthrough else response_obj)
    cost = float(slo.get("response_cost") or kwargs.get("response_cost") or 0.0)
    if passthrough and not cost:
        cost = list_price(model, tokens)

    record = {
        "v": RECORD_VERSION,
        "call_id": str(kwargs.get("litellm_call_id") or slo.get("id") or ""),
        "status": status,
        "route": route,
        "call_type": slo.get("call_type") or kwargs.get("call_type"),
        "model": model,
        "provider": provider,
        **tokens,
        "cost": cost,
        "started_at": _iso(slo.get("startTime") or start_time),
        "ended_at": _iso(slo.get("endTime") or end_time),
        "key_hash": key_hash(identity("user_api_key_hash") or identity("user_api_key")),
        "key_alias": identity("user_api_key_alias"),
        "litellm_user_id": identity("user_api_key_user_id"),
        "litellm_team_id": identity("user_api_key_team_id"),
        "litellm_org_id": identity("user_api_key_org_id"),
        "headers": filter_headers(request.get("headers")),
        "account_uuid": account_uuid(request.get("body")),
        "overhead": overhead_kind(slo, litellm_params),
        "payload_ref": None,
        "error": error,
    }
    payload = {"request": harness_body(_as_dict(request.get("body"))), "response": _as_dict(response)}
    return record, payload


_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I)


def account_uuid(body: Any) -> str | None:
    """The Claude account a Claude Code plan session runs on: an identifier, not a credential.

    Claude Code sends it inside the body's `metadata.user_id`. It goes into the record as well, so a
    call whose body is withheld or never reaches the worker can still be tied to its person. Only a
    UUID is taken, because the field is the caller's to fill and the record itself is not redacted.
    """
    metadata = body.get("metadata") if isinstance(body, dict) else None
    raw = metadata.get("user_id") if isinstance(metadata, dict) else None
    if not isinstance(raw, str):
        return None
    try:
        parsed = json.loads(raw)
    except (ValueError, RecursionError):
        return None
    value = parsed.get("account_uuid") if isinstance(parsed, dict) else None
    return value if isinstance(value, str) and _UUID.fullmatch(value) else None


def harness_body(body: Any) -> Any:
    """The request body as the harness sent it, without what LiteLLM adds before the callback sees it.

    LiteLLM attaches `litellm_metadata` and other `litellm_*` fields (on Chat Completions it writes into
    `metadata` instead): the caller's key and its hash, the requester's IP address and email, budgets
    and routing details. The pipeline reads none of it, and it does not belong in stored payloads.
    """
    if not isinstance(body, dict):
        return body
    kept = {key: value for key, value in body.items() if not str(key).startswith("litellm_")}
    metadata = kept.get("metadata")
    if isinstance(metadata, dict):
        # Claude Code's own metadata is one field; everything else in there on any route is LiteLLM's.
        kept["metadata"] = {"user_id": metadata["user_id"]} if "user_id" in metadata else {}
    return kept
