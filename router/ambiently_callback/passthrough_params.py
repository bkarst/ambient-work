"""Request fields LiteLLM's /v1/messages route would otherwise drop before forwarding.

LiteLLM forwards only the fields named in its `AnthropicMessagesRequestOptionalParams` TypedDict
and discards the rest. Claude Code 2.1.291+ continues a conversation server-side: after the first
request it sends `thread: {"type": "continue", "previous_message_id": …}` with only the new
messages. Without `thread`, Anthropic sees a one-message conversation, so the model loses all
context and a turn that starts with a tool_result is rejected outright. This widens the allow-list
at import time, before any request is handled; the request path itself is untouched (spec § Capture
pipeline: the callback fails open).
"""

from __future__ import annotations

from typing import Any

# What each harness sends alongside `messages` that LiteLLM 1.104 does not yet know.
FORWARDED = {
    "thread": dict[str, Any] | None,  # Claude Code: server-side conversation continuation
    "diagnostics": dict[str, Any] | None,  # Claude Code: sent with every thread request
}


def allow_forwarded_params() -> list[str]:
    """Adds FORWARDED to LiteLLM's allow-list. Returns the names added; empty if LiteLLM has changed shape."""
    try:
        from litellm.llms.anthropic.experimental_pass_through.messages import utils
        from litellm.types.llms import anthropic as types
    except Exception:
        return []
    added = []
    for name, annotation in FORWARDED.items():
        if name in types.AnthropicMessagesRequestOptionalParams.__annotations__:
            continue
        # The TypedDict's annotations are what get_type_hints reads; the key sets are what the
        # filter and the TypedDict constructor accept.
        types.AnthropicMessagesRequestOptionalParams.__annotations__[name] = annotation
        for attr in ("__optional_keys__", "__mutable_keys__"):
            keys = getattr(types.AnthropicMessagesRequestOptionalParams, attr, None)
            if isinstance(keys, frozenset):
                setattr(types.AnthropicMessagesRequestOptionalParams, attr, keys | {name})
        for attr in ("__optional_keys__", "__mutable_keys__"):
            keys = getattr(types.AnthropicMessagesRequest, attr, None)
            if isinstance(keys, frozenset):
                setattr(types.AnthropicMessagesRequest, attr, keys | {name})
        added.append(name)
    # The filter caches the key set once per process; drop whatever it has already computed.
    cache_clear = getattr(
        getattr(utils, "_anthropic_messages_optional_param_keys", None),
        "cache_clear",
        None,
    )
    if cache_clear:
        cache_clear()
    return added
