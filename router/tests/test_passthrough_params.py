"""LiteLLM forwards `thread` on /v1/messages, so Claude Code's server-side continuation survives the proxy."""

from litellm.llms.anthropic.experimental_pass_through.messages.utils import (
    AnthropicMessagesRequestUtils,
)

from ambient_work_callback.passthrough_params import FORWARDED, allow_forwarded_params

# The second request of a Claude Code 2.1.291 session, as the callback captured it: one new
# message and a pointer to the previous reply, in place of the whole conversation.
CONTINUATION = {
    "max_tokens": 32000,
    "system": [{"type": "text", "text": "x-anthropic-billing-header: cc_version=2.1.291"}],
    "thread": {
        "type": "continue",
        "previous_message_id": "msg_011CfmXhSKfPvarAE2Hun4QC",
    },
    "diagnostics": {"previous_message_id": "msg_011CfmXhSKfPvarAE2Hun4QC"},
    "context_management": {"edits": [{"type": "clear_thinking_20251015", "keep": "all"}]},
    "stream": True,
}


def test_thread_and_diagnostics_pass_litellms_filter():
    allow_forwarded_params()
    kept = AnthropicMessagesRequestUtils.get_requested_anthropic_messages_optional_param(
        params=dict(CONTINUATION),
        model="claude-fable-5-1",
        drop_params=True,
        custom_llm_provider="anthropic",
    )
    for name in FORWARDED:
        assert kept[name] == CONTINUATION[name]
    assert kept["context_management"] == CONTINUATION["context_management"]


def test_the_transform_puts_thread_in_the_upstream_body():
    from litellm.llms.anthropic.experimental_pass_through.messages.transformation import (
        AnthropicMessagesConfig,
    )
    from litellm.types.router import GenericLiteLLMParams

    allow_forwarded_params()
    kept = AnthropicMessagesRequestUtils.get_requested_anthropic_messages_optional_param(
        params=dict(CONTINUATION),
        model="claude-fable-5-1",
        drop_params=True,
        custom_llm_provider="anthropic",
    )
    body = AnthropicMessagesConfig().transform_anthropic_messages_request(
        model="claude-fable-5-1",
        messages=[{"role": "user", "content": [{"type": "text", "text": "do the fix"}]}],
        anthropic_messages_optional_request_params=dict(kept),
        litellm_params=GenericLiteLLMParams(),
        headers={},
    )
    assert body["thread"] == CONTINUATION["thread"]
    assert body["messages"][0]["content"][0]["text"] == "do the fix"


def test_adding_twice_is_harmless():
    allow_forwarded_params()
    assert allow_forwarded_params() == []
